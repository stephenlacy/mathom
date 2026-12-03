import { type NextRequest, NextResponse } from "next/server"
import { lookupClient } from "@/lib/oauth/helpers"

export async function GET(
	_request: NextRequest,
	{ params }: { params: Promise<{ clientId: string }> },
) {
	const { clientId } = await params
	const client = await lookupClient(clientId)
	if (!client) {
		return NextResponse.json(
			{ error: "client_not_found", error_description: "Client not found" },
			{ status: 404 },
		)
	}
	return NextResponse.json({
		client_id: client.clientId,
		client_name: client.clientName,
		redirect_uris: client.redirectUris,
		logo_uri: client.logoUri,
	})
}
