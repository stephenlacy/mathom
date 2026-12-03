import type { InstanceLog } from "./instance-logs"
import type { instances } from "./instances"

export * from "./auth"
export * from "./cli-verifications"
export * from "./instance-logs"
export * from "./instances"
export * from "./oauth"

export type Instance = typeof instances.$inferSelect

export type InstanceFull = typeof instances.$inferSelect & {
	logs: InstanceLog[]
}

export type InstanceWithOptionalLogs = typeof instances.$inferSelect & {
	logs?: InstanceLog[]
}
