import { headers } from "next/headers"
import { redirect } from "next/navigation"
import { Sidebar } from "@/components/sidebar"
import { auth } from "@/lib/auth"

export default async function RootLayout({
	children,
}: Readonly<{
	children: React.ReactNode
}>) {
	const session = await auth.api.getSession({ headers: await headers() })
	if (!session?.user) {
		return redirect("/sign-in")
	}
	return (
		<main className="flex flex-1 flex-row font-[family-name:var(--font-geist-mono)]">
			<Sidebar />
			<div className="flex flex-col w-full ml-[256px]">{children}</div>
		</main>
	)
}
