import assert from "node:assert/strict"
import { register } from "node:module"

register("./ts-alias.mjs", import.meta.url)
const { installed } = await import("../lib/adapters.ts")

const node = `"${process.execPath}"`
assert.equal(installed(node), true)
for (const variables of ["A=one", "A=", "A='two words' B=\"three words\"", String.raw`A=two\ words B="quote\" here"`]) {
  assert.equal(installed(`${variables} ${node} --version`), true, `有前置环境变量时应识别实际程序：${variables}`)
  assert.equal(installed(`${variables} bench-missing-${process.pid}`), false, variables)
}
assert.equal(installed('ONLY_A_VALUE="no command"'), false)
assert.equal(installed(`"QUOTED=value" ${node}`), false)
console.log("PASS adapter command: executable lookup after shell variable assignments")
