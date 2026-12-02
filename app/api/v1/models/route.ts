import { adapterFor, modelOf } from "@/lib/adapters"
import { boot } from "@/lib/boot"
import { handle, json } from "@/lib/http"
import { effortLevels, modelChoices, speedLevels } from "@/lib/models"

// The models the page offers for a kind (「开新会话」 and a seat's 「换模型…」).
// The user can always type another id. `fallback` is the default, if known.
export async function GET(request: Request) {
  try {
    await boot()
    const params = new URL(request.url).searchParams
    const kind = params.get("kind") ?? ""
    const refresh = params.get("refresh") === "1"
    const adapter = adapterFor(kind)
    // What an unpicked seat runs on, where its command or client config says.
    const fallback = (adapter && modelOf(adapter)) || null
    return json({ models: modelChoices(kind, { refresh }), fallback, efforts: effortLevels(kind), speeds: speedLevels(kind) })
  } catch (error) {
    return handle(error)
  }
}
