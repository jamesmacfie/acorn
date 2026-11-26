import { createResource, For, Show } from 'solid-js'
import { forgetPluginTrust, readPluginHostState } from '@acorn/client-core/host/plugins'
import { refreshPluginTrust } from '@acorn/client-core/host/plugins/distribution.ts'
import { Button, Row } from '@acorn/client-core/kit/components/primitives.tsx'
import { Section } from '@acorn/client-core/kit/components/layout'
import { Text } from '@acorn/client-core/kit/components/content'
import { firstPartyBundles } from './firstPartyBundles'

/** What this phone allowed or blocked for each plugin bundle, with a way to forget one so the trust
 *  prompt asks again. The phone has no Settings, and a blocked plugin otherwise stays blocked until
 *  the site's storage is cleared (docs/mobile/plugin-custody.md § The trust prompt). */
export function PluginDecisions() {
  // The release's own bundles are trusted at every start, and a dev grant's rows were never a
  // person's answer, so neither is a decision anyone could take back here.
  const shipped = new Set(firstPartyBundles.map((bundle) => bundle.hash))
  const [acks, { refetch }] = createResource(async () =>
    (await readPluginHostState()).acks
      .filter((ack) => !ack.dev && !shipped.has(ack.hash))
      .sort((a, b) => b.decidedAt - a.decidedAt),
  )
  const forget = async (pluginId: string, hash: string) => {
    await forgetPluginTrust({ pluginId, hash })
    await refreshPluginTrust()
    await refetch()
  }
  return (
    <Show when={acks()?.length}>
      <Section label="Plugin decisions">
        <For each={acks()}>
          {(ack) => (
            <Row
              variant="stacked"
              trailing={
                <Button variant="ghost" onPress={() => void forget(ack.pluginId, ack.hash)}>
                  Forget
                </Button>
              }
            >
              <Text emphasis="strong">{ack.pluginId}</Text>
              <Text emphasis="muted">
                {ack.decision === 'accepted' ? 'Allowed' : 'Blocked'} · {ack.version}
              </Text>
            </Row>
          )}
        </For>
      </Section>
    </Show>
  )
}
