"use client"

import type { User } from "better-auth"
import { Copy, LucideArrowDown } from "lucide-react"
import Link from "next/link"
import { useCallback, useEffect, useRef, useState } from "react"
import { ActivityChart } from "@/components/activity-chart"
import { EmptyInstances } from "@/components/empty-instances"
import { InstanceStatus } from "@/components/instance-status"
import { Logs } from "@/components/logs"
import { McpCalls } from "@/components/mcp-calls"
import { McpTools } from "@/components/mcp-tools"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { Instance } from "@/db/schema"
import { useCmdLogs, useMcpLogs } from "@/hooks/use-instance-logs"
import { parseMcpCalls } from "@/lib/mcp-parser"

interface ProcessEvent {
	event: string
	timestamp: string
	signal_number?: number
	exit_code?: number
	action?: string
	[key: string]: any
}

// only what the client renders; never apiKey or env values
export type InstanceViewData = Pick<
	Instance,
	"id" | "name" | "runtime" | "cmd" | "args" | "status" | "exitCode"
>

export function InstanceView({ user, instance }: { user: User; instance: InstanceViewData }) {
	const { data: cmdLogs, isLoading: cmdLoading, isError: cmdError } = useCmdLogs(instance.id!)
	const { data: mcpLogs, isLoading: mcpLoading, isError: mcpError } = useMcpLogs(instance.id!)

	const statusContainerRef = useRef<HTMLDivElement>(null)
	const [showMore, setShowMore] = useState(false)
	const [copied, setCopied] = useState(false)

	const mcpCalls = parseMcpCalls(mcpLogs || [])
	const logs = cmdLogs?.map((log) => log.message) || []

	// Extract process events from logs
	const processEvents =
		cmdLogs?.reduce((acc, log) => {
			try {
				const parsedMessage = JSON.parse(log.message)
				if (parsedMessage?.event) {
					acc.push({
						event: parsedMessage.event,
						timestamp: log.timestamp,
						signal_number: parsedMessage.signal_number,
						exit_code: parsedMessage.exit_code,
						action: parsedMessage.action,
						...parsedMessage,
					})
				}
			} catch {
				// Skip invalid JSON
			}
			return acc
		}, [] as ProcessEvent[]) || []

	const checkScrollPosition = useCallback(() => {
		const container = statusContainerRef.current
		if (!container) return

		const { scrollTop, scrollHeight, clientHeight } = container
		const isScrollable = scrollHeight > clientHeight
		const isAtBottom = Math.abs(scrollHeight - clientHeight - scrollTop) < 5 // 5px tolerance

		setShowMore(isScrollable && !isAtBottom)
	}, [])

	const handleScroll = useCallback(
		(e: Event) => {
			checkScrollPosition()
		},
		[checkScrollPosition],
	)

	useEffect(() => {
		const container = statusContainerRef.current
		if (container) {
			container.addEventListener("scroll", handleScroll)
			return () => container.removeEventListener("scroll", handleScroll)
		}
	}, [handleScroll])

	useEffect(() => {
		// Check scroll position when content changes
		const timeoutId = setTimeout(checkScrollPosition, 100)
		return () => clearTimeout(timeoutId)
	}, [processEvents, checkScrollPosition])

	const endpoint = `${process.env.NEXT_PUBLIC_MATHOM_RUNTIME_URL}/mcp/${instance.id}`

	// ellipsis middle of long text
	const ellipsisMiddle = (text: string, maxLength: number = 50) => {
		if (text.length <= maxLength) return text
		const start = Math.ceil(maxLength / 2) - 1
		const end = Math.floor(maxLength / 2) - 2
		return `${text.slice(0, start)}...${text.slice(-end)}`
	}

	const copyEndpoint = async () => {
		await navigator.clipboard.writeText(endpoint)
		setCopied(true)
		setTimeout(() => setCopied(false), 2000)
	}

	return (
		<div className="flex flex-col p-4 w-full">
			<div className="flex gap-4">
				<div className="flex w-full flex-1 flex-col border-1 border-accent bg-accent/50 rounded-sm p-4">
					<div className="flex items-center justify-between border-b border-b-accent mb-2 pb-2">
						Info
					</div>

					<div className="flex items-center justify-between">
						<div className="">Name</div>
						<div className="text-sm text-foreground/50">{instance.name}</div>
					</div>
					<div className="flex items-center justify-between">
						<div className="">Image</div>
						<div className="text-sm text-foreground/50">{instance.runtime}</div>
					</div>
					<div className="flex items-center justify-between">
						<div className="">Command</div>
						<div className="text-sm text-foreground/50">{instance.cmd}</div>
					</div>
					<div className="flex items-center justify-between">
						<div className="">Arguments</div>
						<div className="text-sm text-foreground/50">{JSON.stringify(instance.args || [])}</div>
					</div>
					<div className="flex items-center justify-between">
						<div className="">Endpoint</div>
						<div className="flex items-center gap-3 ml-4">
							<div className="text-sm text-foreground/50" title={endpoint}>
								<Link href={endpoint} target="_blank">
									{ellipsisMiddle(endpoint)}
								</Link>
							</div>
							<Tooltip open={copied}>
								<TooltipTrigger asChild>
									<Button
										variant="secondary"
										size="sm"
										className="h-6 w-6 p-0 hover:bg-accent"
										onClick={copyEndpoint}
									>
										<Copy className="h-3 w-3" />
									</Button>
								</TooltipTrigger>
								<TooltipContent>Copied!</TooltipContent>
							</Tooltip>
						</div>
					</div>
				</div>

				<div className="relative flex w-full flex-1 flex-col border-1 border-accent bg-accent/50 rounded-sm p-4">
					{showMore && (
						<div className="flex absolute z-10 text-sm text-foreground/50 mt-2 bottom-4 left-0 right-0 items-center justify-center">
							<Button
								variant="secondary"
								className="h-7 rounded-2xl shadow-2xl border-foreground/20 border text-foreground/80"
								onClick={() => {
									statusContainerRef.current?.scrollTo({
										top: statusContainerRef.current.scrollHeight,
										behavior: "smooth",
									})
								}}
							>
								More <LucideArrowDown className="ml-1 h-4 w-4" />
							</Button>
						</div>
					)}
					<div className="flex items-center justify-between border-b border-b-accent mb-2 pb-2">
						<span>Status</span>
						<InstanceStatus
							status={instance.status}
							exitCode={instance.exitCode}
							className="text-sm"
						/>
					</div>
					<div ref={statusContainerRef} className="space-y-1 flex-1 overflow-y-auto max-h-45">
						{processEvents.length > 0 ? (
							processEvents.map((event, index) => (
								<div key={index} className="relative flex items-center justify-between text-xs">
									<div className="flex items-center gap-2">
										<div
											className={`w-2 h-2 rounded-full ${
												event.event === "process_start"
													? "bg-green-400"
													: event.event === "process_exit"
														? event.signal_number === 0 || event.exit_code === 0
															? "bg-gray-400"
															: "bg-red-400"
														: event.event === "signal_received"
															? "bg-orange-400"
															: "bg-gray-400"
											}`}
										/>
										<span className="text-foreground/70">
											{event.event}
											{event.event === "process_exit" &&
												(event.signal_number !== undefined || event.exit_code !== undefined) && (
													<span className="ml-1 text-xs opacity-75">
														({event.signal_number ?? event.exit_code})
													</span>
												)}
										</span>
									</div>
									<div className="text-foreground/50">
										{new Date(event.timestamp).toLocaleTimeString()}
									</div>
									{index < processEvents.length - 1 ? (
										<div className="absolute left-[4px] bottom-[-4px] w-[1px] h-[4px] bg-border"></div>
									) : null}
								</div>
							))
						) : (
							<div className="text-foreground/50 text-sm text-center justify-center items-center flex h-full flex-1">
								No process events
							</div>
						)}
					</div>
				</div>
				<ActivityChart mcpCalls={mcpCalls} />
			</div>
			<div className="flex gap-4 mt-4">
				<div className="flex-1">
					{mcpLoading ? (
						<div className="relative flex flex-col border-1 bg-accent/50 h-[600px] max-h-[900px] w-full rounded-sm inset-shadow-md inset-shadow-accent">
							<div className="p-4 border-b border-accent">History</div>
							<div className="flex items-center justify-center h-full">
								<div className="text-foreground/50 text-sm">Loading MCP calls...</div>
							</div>
						</div>
					) : mcpError ? (
						<div className="relative flex flex-col border-1 bg-accent/50 h-[600px] max-h-[900px] w-full rounded-sm inset-shadow-md inset-shadow-accent">
							<div className="p-4 border-b border-accent">History</div>
							<div className="flex items-center justify-center h-full">
								<div className="text-red-500 text-sm">Error loading MCP calls</div>
							</div>
						</div>
					) : (
						<McpCalls calls={mcpCalls} className="flex-1" />
					)}
				</div>
				<EmptyInstances first={false} instance={instance} className="flex-1" />
			</div>
			<div className="grid grid-cols-2 gap-4 mt-4">
				<div className="flex-1">
					{mcpLoading ? (
						<div className="relative flex flex-col border-1 bg-accent/50 h-[600px] max-h-[900px] w-full rounded-sm inset-shadow-md inset-shadow-accent">
							<div className="p-4 border-b border-accent">Tools</div>
							<div className="flex items-center justify-center h-full">
								<div className="text-foreground/50 text-sm">Loading tools...</div>
							</div>
						</div>
					) : mcpError ? (
						<div className="relative flex flex-col border-1 bg-accent/50 h-[600px] max-h-[900px] w-full rounded-sm inset-shadow-md inset-shadow-accent">
							<div className="p-4 border-b border-accent">Tools</div>
							<div className="flex items-center justify-center h-full">
								<div className="text-red-500 text-sm">Error loading tools</div>
							</div>
						</div>
					) : (
						<McpTools mcpCalls={mcpCalls} className="flex-1" />
					)}
				</div>
				<div className="flex-1">
					{cmdLoading ? (
						<div className="relative flex flex-col border-1 bg-accent/50 h-[600px] max-h-[900px] w-full rounded-sm inset-shadow-md inset-shadow-accent">
							<div className="p-4 border-b border-accent">Logs</div>
							<div className="flex items-center justify-center h-full">
								<div className="text-foreground/50 text-sm">Loading logs...</div>
							</div>
						</div>
					) : cmdError ? (
						<div className="relative flex flex-col border-1 bg-accent/50 h-[600px] max-h-[900px] w-full rounded-sm inset-shadow-md inset-shadow-accent">
							<div className="p-4 border-b border-accent">Logs</div>
							<div className="flex items-center justify-center h-full">
								<div className="text-red-500 text-sm">Error loading logs</div>
							</div>
						</div>
					) : (
						<Logs logs={logs} className="" />
					)}
				</div>
			</div>
		</div>
	)
}
