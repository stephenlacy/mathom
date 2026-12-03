import { Button } from "@/components/ui/button"

type AuthorizeProps =
	| { error: string; clientName?: never; scopes?: never; fields?: never; csrfToken?: never }
	| {
			error?: never
			clientName: string
			scopes: string[]
			fields: Record<string, string>
			csrfToken: string
	  }

export function OauthAuthorize({ error, clientName, scopes, fields, csrfToken }: AuthorizeProps) {
	return (
		<main className="flex flex-1 justify-center items-center p-6">
			<div className="flex flex-col justify-center p-8 border-1 bg-accent/20 rounded-md gap-4 max-w-md w-full">
				<h2 className="text-2xl font-semibold">MCP server Auth Request</h2>
				{error !== undefined ? (
					<p className="text-destructive">Invalid authorization request: {error}</p>
				) : (
					<>
						<p className="text-foreground/80">
							<span className="font-bold">{clientName}</span> is requesting access to your account.
						</p>

						{scopes.length > 0 && (
							<div className="mt-4">
								<p className="font-medium mb-2">This app will be able to:</p>
								<ul className="list-disc pl-5 space-y-1">
									{scopes.map((scope) => (
										<li key={scope} className="text-sm">
											{scope}
										</li>
									))}
								</ul>
							</div>
						)}

						<form action="/api/oauth/authorize" method="POST" className="flex flex-row gap-4 mt-6">
							{Object.entries(fields).map(([name, value]) => (
								<input key={name} type="hidden" name={name} value={value} />
							))}
							<input type="hidden" name="csrf_token" value={csrfToken} />
							<Button
								variant="outline"
								type="submit"
								name="decision"
								value="deny"
								className="flex-1"
							>
								Deny
							</Button>
							<Button
								variant="default"
								type="submit"
								name="decision"
								value="approve"
								className="flex-1"
							>
								Approve
							</Button>
						</form>
					</>
				)}
			</div>
		</main>
	)
}
