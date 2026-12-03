import { describe, expect, it } from "vitest"
import { safeRedirectPath } from "./redirect"

describe("safeRedirectPath", () => {
	it.each([
		"//evil.com",
		"//evil.com/path",
		"/\\evil.com",
		"/\\/evil.com",
		"/\t/evil.com",
		"/\n/evil.com",
		"https://evil.com",
		"evil",
		"",
	])("rejects %s", (v) => {
		expect(safeRedirectPath(v)).toBe("/")
	})

	it.each(["/", "/dash", "/oauth/authorize?client_id=a&redirect_uri=https%3A%2F%2Fx"])(
		"keeps %s",
		(v) => {
			expect(safeRedirectPath(v)).toBe(v)
		},
	)

	it("handles missing values", () => {
		expect(safeRedirectPath(undefined)).toBe("/")
		expect(safeRedirectPath(null)).toBe("/")
	})
})
