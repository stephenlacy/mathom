import { useMutation, useQuery } from "@tanstack/react-query"

interface VerifyCodeResponse {
	status: "pending"
}

interface CompleteAuthResponse {
	success: boolean
	error?: string
}

// Query to verify a CLI code
async function verifyCliCode(code: string): Promise<VerifyCodeResponse> {
	const response = await fetch(`/api/v1/auth/cli-verification/${code}`)

	if (!response.ok) {
		throw new Error("Invalid or expired verification code")
	}

	return response.json()
}

// Mutation to complete CLI authentication
async function completeCliAuth(code: string): Promise<CompleteAuthResponse> {
	const response = await fetch(`/api/v1/auth/cli-verification/${code}/complete`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
		},
	})

	if (!response.ok) {
		const errorData = await response.json()
		throw new Error(errorData.error || "Unable to complete verification")
	}

	return response.json()
}

export const verifyCliCodeOptions = (code: string | null) => ({
	queryKey: ["cli-verification", code],
	queryFn: () => verifyCliCode(code!),
	enabled: !!code,
	retry: false, // Don't retry on invalid codes
	staleTime: 0, // Always check freshness
	// completing consumes the code; a refetch would then 404
	refetchOnWindowFocus: false,
})

export function useVerifyCliCode(code: string | null) {
	return useQuery(verifyCliCodeOptions(code))
}

// no refetch on success: a completed code 404s, which would render as an invalid code
export const completeCliAuthOptions = () => ({
	mutationFn: completeCliAuth,
})

export function useCompleteCliAuth() {
	return useMutation(completeCliAuthOptions())
}
