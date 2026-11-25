// The shared config, plus the cost lines' schema, which lives beside its writer and out of the boot
// graph (`agentCostLines` says why).
import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  schema: ['./src/node/schema.ts', './src/server/sessions/costLinesSchema.ts'],
  out: './migrations',
})
