import type { TestContext } from "node:test"
import { openCoordinator, type Coordinator } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { OpenCommsOperator } from "../../../src/operator.js"
import { sandbox } from "./fixtures.js"
export { press, fits, display, reviewed } from "../core/tui-keys.js"

export function keyboard(t: TestContext) {
  const { root, folder, nodes } = sandbox(t)
  const old = process.env.OPENCOMMS_CONFIG_DIR
  const config = folder("personal")
  process.env.OPENCOMMS_CONFIG_DIR = config
  t.after(() => {
    if (old === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = old
  })
  const project = folder("unrelated repository")
  const operator = new OpenCommsOperator()
  nodes.push(operator)
  const open = async (path: string | null = null, wrap?: (backend: Coordinator) => Coordinator) => {
    const backend = await openCoordinator(path)
    nodes.push(backend)
    const model = new TuiController(wrap?.(backend) ?? backend)
    await model.refresh()
    return { backend, model }
  }
  return { root, project, config, operator, open, nodes, folder }
}
