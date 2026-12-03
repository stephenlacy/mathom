"use client"
import Image from "next/image"
import { useRouter } from "next/navigation"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { authClient } from "@/app/auth-client"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { config } from "@/lib/config"
import { safeRedirectPath } from "@/lib/oauth/redirect"
import { cn } from "@/lib/utils"

export function LoginForm({
	className,
	redirectTo,
	...props
}: {
	className?: string
	redirectTo?: string
}) {
	const [email, setEmail] = useState("")
	const [loading, setLoading] = useState(false)
	const router = useRouter()

	useEffect(() => {
		const autoSignInLocal = async () => {
			if (config.isLocal) {
				console.log("Local mode detected, attempting auto-login...")
				try {
					setLoading(true)
					await authClient.signIn.anonymous()

					// Redirect to the intended destination or home
					const redirectUrl = safeRedirectPath(redirectTo)
					router.push(redirectUrl)
				} catch (error) {
					toast.error("Auto-login failed", {
						description: error instanceof Error ? error.message : "Unknown error occurred",
					})
					setLoading(false)
				}
			}
		}

		autoSignInLocal()
	}, [redirectTo, router])
	const emailLogin = async () => {
		setLoading(true)
		await authClient.signIn.magicLink({
			email,
			callbackURL: safeRedirectPath(redirectTo),
		})
		setLoading(false)
	}

	const signInGithub = async () => {
		setLoading(true)
		await authClient.signIn
			.social({
				provider: "github",
				callbackURL: safeRedirectPath(redirectTo),
			})
			.catch(() => {
				setLoading(false)
			})
	}

	if (loading && config.isLocal) {
		return (
			<div className={cn("flex flex-col gap-6 font-mono", className)} {...props}>
				<Card className="w-full border-accent">
					<CardHeader>
						<Image
							src={"/logo.png"}
							alt="Logo"
							width={100}
							height={100}
							className="w-20 h-20 mx-auto mb-4 border-3 border-accent shadow-md rounded-sm"
						/>
						<CardTitle className="text-2xl uppercase">Auto-signing in...</CardTitle>
						<CardDescription>Detected local development mode</CardDescription>
					</CardHeader>
				</Card>
			</div>
		)
	}

	return (
		<div className={cn("flex flex-col gap-6 font-mono", className)} {...props}>
			<Card className="w-full border-accent">
				<CardHeader>
					<Image
						src={"/logo.png"}
						alt="Logo"
						width={100}
						height={100}
						className="w-20 h-20 mx-auto mb-4 border-3 border-accent shadow-md rounded-sm"
					/>
					<CardTitle className="text-2xl uppercase">Sign in</CardTitle>
				</CardHeader>
				<CardContent className="border-t-1 border-accent">
					<div className="flex flex-col gap-6 mt-6">
						<Button
							onClick={() => signInGithub()}
							type="submit"
							className="w-full uppercase"
							disabled={loading}
						>
							<GithubIcon /> Login with Github
						</Button>
					</div>
				</CardContent>
				<div className="flex items-center justify-center gap-2">
					<div className="w-1/3 h-px bg-accent" />
					<span className="text-sm text-muted-foreground mx-3">or</span>
					<div className="w-1/3 h-px bg-accent" />
				</div>
				<CardContent className="">
					<div className="flex flex-col gap-6">
						<div className="grid gap-2">
							<CardDescription>Enter your email to login</CardDescription>
							<Label htmlFor="email">Email</Label>
							<Input
								value={email}
								onChange={(e) => setEmail(e.target.value)}
								id="email"
								type="email"
								placeholder="me@example.com"
								required
							/>
						</div>
						<Button
							onClick={() => emailLogin()}
							type="submit"
							className="w-full uppercase"
							disabled={loading || email.length < 3}
						>
							Login
						</Button>
					</div>
				</CardContent>
			</Card>
			<div className="text-xs flex items-center gap-5 py-3 justify-center underline underline-offset-3 decoration-dotted decoration-foreground/20">
				<a href="/terms" className="text-muted-foreground hover:text-foreground">
					Terms of Service
				</a>
				<a href="/privacy" className="text-muted-foreground hover:text-foreground">
					Privacy Policy
				</a>
			</div>
		</div>
	)
}

// lucide-react v1 dropped brand icons
function GithubIcon() {
	return (
		<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
			<path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
		</svg>
	)
}
