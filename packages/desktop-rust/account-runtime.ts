import { makeRuntime } from "../core/src/effect/runtime"
import { LayerNode } from "../core/src/effect/layer-node"
import { BharatCodeAccount } from "../opencode/src/bharatcode/account"
import { BharatCodeCatalog } from "../opencode/src/bharatcode/catalog"
import { BharatCodeDictation } from "../opencode/src/bharatcode/dictation"

// Only credential storage, OAuth, discovery and transcription are shared with
// Desktop 1.x. No legacy server, provider, plugin or session runtime is started.
export const accountRuntime = makeRuntime(BharatCodeAccount.Service, BharatCodeAccount.defaultLayer)
export const catalogRuntime = makeRuntime(BharatCodeCatalog.Service, BharatCodeCatalog.defaultLayer)
export const dictationRuntime = makeRuntime(BharatCodeDictation.Service, LayerNode.compile(BharatCodeDictation.node))
