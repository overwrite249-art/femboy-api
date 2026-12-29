/**
 * The model catalogue.
 *
 * What a caller may use is the union of what the channels serving their group
 * advertise, not a hand-maintained list - a static list drifts, and a drifted
 * catalogue is a support ticket that looks like an outage.
 *
 * A channel with an empty `models` array is a deliberate catch-all: it will
 * serve anything asked of it. Those cannot be enumerated, so they contribute
 * nothing here even though requests to them succeed.
 */

import { channels, modelMappings } from "../db/index.ts"

export type ModelCard = {
	id: string
	object: "model"
	created: number
	owned_by: string
}

/** Distinct model names the group can reach, sorted for a stable response. */
export async function listModelsForGroup(group: string): Promise<string[]> {
	const collection = await channels()
	// `autoDisabled: false` would not match rows that never had the field, and
	// an auto-disabled channel is already status "disabled".
	const enabled = await collection.find({ status: "enabled" })

	const names = new Set<string>()
	const catchAll = new Set<string>()
	for (const channel of enabled) {
		if (channel.autoDisabled === true) continue
		// Same grant rule as routing (serves()): an empty group list offers the
		// channel to nobody, and "*" offers it to everyone. The old check had
		// both backwards, so /v1/models disagreed with what actually routed.
		const groups = Array.isArray(channel.groups) ? channel.groups : []
		if (!groups.includes(group) && !groups.includes("*")) continue
		const models = Array.isArray(channel.models) ? channel.models : []
		if (models.length === 0 || models.includes("*")) catchAll.add(channel._id)
		for (const model of models) {
			if (typeof model === "string" && model !== "" && model !== "*") names.add(model)
		}
	}

	// Aliases are usable names too, so a client that only reads /v1/models can
	// still discover them. A channel is elected by the name that was asked for,
	// so an alias it does not list itself works only on a catch-all channel.
	const mappings = catchAll.size > 0 ? await (await modelMappings()).find({}) : []
	for (const mapping of mappings) {
		if (mapping.channelId && !catchAll.has(mapping.channelId)) continue
		if (typeof mapping.from === "string" && mapping.from !== "") names.add(mapping.from)
	}

	return [...names].sort()
}

export async function modelCardsForGroup(group: string, ownedBy = "femboy-api"): Promise<ModelCard[]> {
	const created = Math.floor(Date.now() / 1000)
	const names = await listModelsForGroup(group)
	return names.map((id) => ({ id, object: "model" as const, created, owned_by: ownedBy }))
}
