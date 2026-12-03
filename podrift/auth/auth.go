package auth

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gofrs/uuid/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stephenlacy/podrift/pkg"
	"go.jetify.com/typeid"
)

const (
	MetadataEndpoint = "/.well-known/oauth-authorization-server"
	// ProtectedResourceEndpoint  = "/.well-known/oauth-protected-resource"
	AuthorizeEndpoint          = "/oauth/authorize"    // WEB_URL + AuthorizeEndpoint
	TokenEndpoint              = "/api/oauth/token"    // WEB_URL + TokenEndpoint
	ClientRegistrationEndpoint = "/api/oauth/register" // "/register"
	RevocationEndpoint         = "/oauth/revoke"
	ONE_MiB                    = 1048576
	WebURL                     = "http://localhost:5050"
)

var (
	ResponseTypes                 = []string{"code"}
	GrantTypes                    = []string{"authorization_code", "refresh_token"}
	ResponseModesSupported        = []string{"query"}
	ResponseTypesSupported        = []string{"code"}
	CodeChallengeMethodsSupported = []string{"S256"}
	AuthMethodsSupported          = []string{"none", "client_secret_basic", "client_secret_post"}
)

// extractApiKey extracts API key from X-Api-Key or Authorization Bearer headers
func extractApiKey(r *http.Request) (string, error) {
	apiKey := r.Header.Get("X-Api-Key")
	if apiKey != "" {
		return apiKey, nil
	}

	authHeader := r.Header.Get("Authorization")
	if authHeader == "" {
		return "", pkg.NewError(pkg.ERROR_MISSING_API_KEY)
	}

	// Validate Bearer token format strictly
	if !strings.HasPrefix(authHeader, "Bearer ") {
		return "", pkg.NewError(pkg.ERROR_INVALID_TOKEN)
	}
	if len(authHeader) <= 7 {
		return "", pkg.NewError(pkg.ERROR_INVALID_TOKEN)
	}
	apiKey = strings.TrimSpace(authHeader[7:])
	if apiKey == "" {
		return "", pkg.NewError(pkg.ERROR_INVALID_TOKEN)
	}

	return apiKey, nil
}

// extractBearerToken extracts token from Authorization Bearer header only
func extractBearerToken(authHeader string) (string, error) {
	// Validate Bearer token format strictly
	if !strings.HasPrefix(authHeader, "Bearer ") {
		return "", pkg.NewError(pkg.ERROR_INVALID_TOKEN)
	}
	if len(authHeader) <= 7 {
		return "", pkg.NewError(pkg.ERROR_INVALID_TOKEN)
	}
	token := strings.TrimSpace(authHeader[7:])
	if token == "" {
		return "", pkg.NewError(pkg.ERROR_INVALID_TOKEN)
	}
	return token, nil
}

// api_keys.config_id values issued by the dashboard
const (
	ConfigUser     = "default"
	ConfigInstance = "instance"
)

// hashApiKey matches better-auth's defaultKeyHasher: base64url(sha256(key)) without padding
func hashApiKey(apiKey string) string {
	sum := sha256.Sum256([]byte(apiKey))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// validateApiKey returns the owner of an enabled, unexpired key with the given config id
func validateApiKey(db *pgxpool.Pool, ctx context.Context, apiKey string, configID string) (uuid.UUID, error) {
	var userID uuid.UUID
	err := db.QueryRow(ctx, `SELECT user_id FROM api_keys
		WHERE key = $1 AND config_id = $2 AND enabled = true
		AND (expires_at IS NULL OR expires_at > timezone('utc', now()))`,
		hashApiKey(apiKey), configID).Scan(&userID)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, pkg.NewError(pkg.ERROR_INVALID_API_KEY)
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("api key query: %w", err)
	}
	return userID, nil
}

// validateOAuthToken looks up an access token by the hash the dashboard stores in
// oauth_tokens.token_id: lowercase hex sha256 of the full "userId:grantId:secret" string
func validateOAuthToken(db *pgxpool.Pool, oauthClients *pkg.AuthCache, ctx context.Context, token string) (uuid.UUID, error) {
	tokenID := pkg.GenerateTokenID(token)
	if cached := oauthClients.GetByHeader(tokenID); cached != nil {
		return cached.UserID, nil
	}

	var userID uuid.UUID
	var expiresAt time.Time
	err := db.QueryRow(ctx, `SELECT user_id, expires_at FROM oauth_tokens
		WHERE token_id = $1 AND expires_at > timezone('utc', now())`, tokenID).Scan(&userID, &expiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, pkg.NewError(pkg.ERROR_INVALID_TOKEN)
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("oauth token query: %w", err)
	}
	// pgx decodes timestamp without time zone as UTC, which is how the dashboard writes it
	oauthClients.Insert(tokenID, userID, expiresAt)
	return userID, nil
}

// isOAuthTokenFormat rejects malformed "userId:grantId:secret" tokens before hitting the database
func isOAuthTokenFormat(token string) bool {
	parts := strings.Split(token, ":")
	if len(parts) != 3 || parts[2] == "" {
		return false
	}
	if _, err := typeid.FromString(parts[0]); err != nil {
		return false
	}
	_, err := typeid.FromString(parts[1])
	return err == nil
}

// HandleAuth serves OAuth discovery and authenticates the user behind a request.
// handled is true when the response has been written or auth failed.
func HandleAuth(db *pgxpool.Pool, oauthClients *pkg.AuthCache, item *pkg.Container, w http.ResponseWriter, r *http.Request) (bool, uuid.UUID, error) {
	addCorsHeaders(w, r)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return true, uuid.Nil, nil
	}

	scheme := r.URL.Scheme
	if scheme == "" {
		scheme = "http://"
	}
	basePath := scheme + item.Domain + ":" + strconv.Itoa(item.HostPort)

	if r.URL.Path == MetadataEndpoint {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(pkg.OauthMetadata{
			Issuer:                            basePath,
			AuthorizationEndpoint:             WebURL + AuthorizeEndpoint,
			TokenEndpoint:                     WebURL + TokenEndpoint,
			RegistrationEndpoint:              WebURL + ClientRegistrationEndpoint,
			ScopesSupported:                   []string{"read", "write"},
			ResponseTypesSupported:            ResponseTypes,
			GrantTypesSupported:               GrantTypes,
			TokenEndpointAuthMethodsSupported: AuthMethodsSupported,
			RevocationEndpoint:                basePath + RevocationEndpoint,
			CodeChallengeMethodsSupported:     CodeChallengeMethodsSupported,
		})
		return true, uuid.Nil, nil
	}

	if apiKey := r.Header.Get("X-Api-Key"); apiKey != "" {
		userID, err := validateApiKey(db, r.Context(), apiKey, ConfigUser)
		if err != nil {
			return true, uuid.Nil, err
		}
		return false, userID, nil
	}

	authHeader := r.Header.Get("Authorization")
	if authHeader == "" {
		return true, uuid.Nil, pkg.NewError(pkg.ERROR_MISSING_AUTH_HEADER)
	}
	token, err := extractBearerToken(authHeader)
	if err != nil {
		return true, uuid.Nil, err
	}
	if !isOAuthTokenFormat(token) {
		return true, uuid.Nil, pkg.NewError(pkg.ERROR_INVALID_TOKEN)
	}
	userID, err := validateOAuthToken(db, oauthClients, r.Context(), token)
	if err != nil {
		return true, uuid.Nil, err
	}
	return false, userID, nil
}

// HandleInstanceAuth authenticates an instance-scoped key, returning its owner and the raw key
// so the caller can bind it to instances.api_key.
func HandleInstanceAuth(db *pgxpool.Pool, r *http.Request) (uuid.UUID, string, error) {
	apiKey, err := extractApiKey(r)
	if err != nil {
		return uuid.Nil, "", err
	}
	userID, err := validateApiKey(db, r.Context(), apiKey, ConfigInstance)
	if err != nil {
		return uuid.Nil, "", err
	}
	return userID, apiKey, nil
}

// addCorsHeaders adds CORS headers to HTTP responses
func addCorsHeaders(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Api-Key, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID")
	w.Header().Set("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version")
	w.Header().Set("Access-Control-Allow-Credentials", "true")
}
