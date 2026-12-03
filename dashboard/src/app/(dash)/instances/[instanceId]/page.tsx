import { notFound } from "next/navigation"
import { Topbar } from "@/components/topbar"
import { getInstance } from "@/core/instances"
import { getUser } from "@/lib/auth"
import { InstanceView, type InstanceViewData } from "./view"

export default async function InstancePage({
	params,
}: {
	params: Promise<{ instanceId: string }>
}) {
	const p = await params

	const user = await getUser()

	const instance = await getInstance(user.id, p.instanceId).catch((err) => {
		if (err.message === "Instance not found") {
			return null
		}
		throw err
	})

	if (!instance) {
		return notFound()
	}

	const view: InstanceViewData = {
		id: instance.id,
		name: instance.name,
		runtime: instance.runtime,
		cmd: instance.cmd,
		args: instance.args,
		status: instance.status,
		exitCode: instance.exitCode,
	}

	return (
		<div>
			<Topbar routes={[{ id: instance.id, label: instance.name }]} />
			<InstanceView user={user} instance={view} />
		</div>
	)
}
