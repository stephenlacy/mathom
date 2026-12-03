package pkg

import (
	"sync"
	"testing"
	"time"

	"github.com/gofrs/uuid/v5"
)

func TestAuthCacheExpiredEntryNotReturnedConcurrently(t *testing.T) {
	c := &AuthCache{}
	for i := 0; i < 50; i++ {
		c.Insert("expired", uuid.Nil, time.Now().Add(-time.Minute))
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	var hits int
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if c.GetByHeader("expired") != nil {
				mu.Lock()
				hits++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if hits != 0 {
		t.Fatalf("expired entry returned %d times", hits)
	}
}
