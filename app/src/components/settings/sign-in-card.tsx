import { useMutation, useQuery } from '@apollo/client';
import { useState } from 'react';
import { View } from 'react-native';
import { graphql } from '@/__generated__/gql';
import { type SsoSetupQuery, SsoSource } from '@/__generated__/graphql';
import { useAppForm } from '@/components/app-form';
import { CardLayout } from '@/components/card-layout';
import { ConfirmButton } from '@/components/confirm-button';
import { EmptyState } from '@/components/empty-state';
import { List } from '@/components/list';
import { ListItem } from '@/components/list-item';
import { LoadError } from '@/components/load-state';
import { Alert } from '@/components/ui/alert';
import { Form } from '@/components/ui/form';
import { formatDateTime } from '@/lib/format';

// Pairing the instance with OIDC providers (heautou, or any that supports Dynamic Client
// Registration) by pasting the setup URL each gives you. The login page's buttons are
// `authConfig.ssoProviders`, so both queries are asked again after a change: neither answer has
// an id to update in place.

export const SSO_SETUP = graphql(`
  query SsoSetup {
    ssoSetup {
      canPair
      maxProviders
      setupWindowEndsAt
      providers {
        providerId
        name
        source
        issuer
        redirectUri
      }
    }
  }
`);

const PAIR_SSO = graphql(`
  mutation PairSso($setupUrl: String!) {
    pairSso(setupUrl: $setupUrl) {
      canPair
      providers {
        providerId
        name
      }
    }
  }
`);

const UNPAIR_SSO = graphql(`
  mutation UnpairSso($providerId: String!) {
    unpairSso(providerId: $providerId) {
      canPair
    }
  }
`);

const REFETCH = { refetchQueries: ['SsoSetup', 'AuthConfig'], awaitRefetchQueries: true };

/** What a provider with no name of its own is called. Matches the server's default. */
const UNNAMED = 'SSO';

/** What a failed pairing says when the error carries no message of its own. */
const PAIR_FAILED = 'Could not pair with the provider. Try again.';

/** What `ssoSetup` answers. */
export type SsoSetup = SsoSetupQuery['ssoSetup'];
/** One provider `ssoSetup` lists. */
type ProviderSetup = SsoSetup['providers'][number];

/**
 * Whether another provider can be paired beside the ones there are.
 *
 * @param setup - What `ssoSetup` answered.
 * @returns True while fewer than `maxProviders` are paired. The environment's provider is not counted.
 */
export function hasRoomForProvider(setup: SsoSetup): boolean {
  const paired = setup.providers.filter((provider) => provider.source === SsoSource.Paired);
  return paired.length < setup.maxProviders;
}

/**
 * Says when pairing from the login page closes, on an instance nobody has signed up to.
 *
 * @param endsAt - `ssoSetup.setupWindowEndsAt`.
 * @returns The time, written out.
 */
export function setupWindowEnd(endsAt: SsoSetup['setupWindowEndsAt'] | undefined): string {
  return endsAt ? formatDateTime(endsAt) : 'a few minutes after it started';
}

/**
 * The paste-and-connect form. The server decides who may pair; this only asks.
 *
 * @param props.onPaired - Called with the new provider's name once it is paired.
 */
export function PairSsoForm({ onPaired }: { onPaired?: ((name: string) => void) | undefined }) {
  const [pairSso] = useMutation(PAIR_SSO, REFETCH);
  const known = useQuery(SSO_SETUP).data?.ssoSetup.providers ?? [];
  const [failure, setFailure] = useState<string | null>(null);

  const form = useAppForm({
    defaultValues: { setupUrl: '' },
    onSubmit: async ({ value, formApi }) => {
      setFailure(null);
      try {
        const { data } = await pairSso({ variables: { setupUrl: value.setupUrl.trim() } });
        formApi.reset();
        const knownIds = new Set(known.map((provider) => provider.providerId));
        const added = data?.pairSso.providers.find((provider) => knownIds.has(provider.providerId) === false);
        onPaired?.(added?.name ?? UNNAMED);
      } catch (error) {
        setFailure(error instanceof Error ? error.message : PAIR_FAILED);
      }
    },
  });

  return (
    <form.AppForm>
      <Form className="gap-4">
        {failure === null ? null : <Alert variant="destructive" title="Could not pair" description={failure} />}
        <form.AppField
          name="setupUrl"
          validators={{ onChange: ({ value }) => (value.trim() === '' ? 'Paste the setup URL.' : undefined) }}
        >
          {(field) => (
            <field.InputField
              label="Setup URL"
              type="url"
              placeholder="https://id.example.com/oidc#setup=…"
              autoCapitalize="none"
              autoCorrect={false}
              description="Your provider's admin makes this for Philotes. It works once, and only for a short while. Anyone the provider vouches for can sign in as their address here."
            />
          )}
        </form.AppField>
        <form.SubmitButton createLabel="Connect" loadingLabel="Connecting…" />
      </Form>
    </form.AppForm>
  );
}

/**
 * Says where a provider came from and what it signs in through.
 *
 * @param provider - One of `ssoSetup`'s providers.
 * @returns The row's description.
 */
function providerDetails(provider: ProviderSetup): string {
  const where = provider.issuer ?? 'An OpenID Connect provider';
  if (provider.source === SsoSource.Env) {
    return `${where}. Set by OIDC_ISSUER in the server's environment, so it is changed there. Its redirect URI is ${provider.redirectUri}.`;
  }
  return `${where}.`;
}

/**
 * The providers the login page offers, an Unpair for each paired one, and a paste field to add
 * another. A provider set in the server's environment is listed but cannot be changed here.
 */
function SsoSettings() {
  const { data, error, refetch } = useQuery(SSO_SETUP);
  const [unpairSso] = useMutation(UNPAIR_SSO, REFETCH);
  const [unpairing, setUnpairing] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const setup = data?.ssoSetup;

  if (setup === undefined) {
    return error ? <LoadError compact error={error} what="the sign-in setup" onRetry={() => refetch()} /> : null;
  }
  const hasRoom = hasRoomForProvider(setup);

  /**
   * Unpairs a provider, saying why when it fails.
   *
   * @param providerId - The provider.
   */
  async function unpair(providerId: string) {
    setFailure(null);
    setUnpairing(providerId);
    try {
      await unpairSso({ variables: { providerId } });
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : 'Could not unpair. Try again.');
    } finally {
      setUnpairing(null);
    }
  }

  return (
    <View className="gap-4">
      {failure === null ? null : <Alert variant="destructive" title="Could not unpair" description={failure} />}
      {setup.providers.length === 0 ? (
        <EmptyState compact title="No providers yet. Paste a setup URL to pair one." />
      ) : (
        <List
          label="Sign-in providers"
          contentSlot={setup.providers.map((provider) => (
            <ListItem
              key={provider.providerId}
              title={`Sign in with ${provider.name}`}
              description={providerDetails(provider)}
              actionSlot={
                provider.source === SsoSource.Paired && setup.canPair ? (
                  <ConfirmButton
                    aria-label={`Unpair ${provider.name}`}
                    size="sm"
                    content="Unpair"
                    variant="destructive-outline"
                    loading={unpairing === provider.providerId}
                    title={`Unpair ${provider.name}?`}
                    description="Its button leaves the login page and Philotes's client is deleted at the provider. Accounts stay, and can still sign in with a password, an emailed link or another provider."
                    confirmLabel="Unpair"
                    onConfirm={() => void unpair(provider.providerId)}
                  />
                ) : undefined
              }
            />
          ))}
        />
      )}
      {setup.canPair && hasRoom ? <PairSsoForm /> : null}
      {setup.canPair && hasRoom === false ? (
        <Alert
          variant="info"
          title={`${setup.maxProviders} providers are paired`}
          description="That is as many as an instance can have. Unpair one to add another."
        />
      ) : null}
    </View>
  );
}

/** Settings' sign-in card: pairing the instance with OpenID Connect providers. Settings shows it to the admin only. */
export function SignInCard() {
  return (
    <CardLayout
      level={2}
      title="Sign-in"
      description="People can always sign in with a password. Each OpenID Connect provider paired here adds a button for it on the login page."
      contentSlot={<SsoSettings />}
    />
  );
}
