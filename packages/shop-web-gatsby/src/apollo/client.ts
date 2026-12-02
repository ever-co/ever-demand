import {
	ApolloClient,
	ApolloLink,
	CombinedGraphQLErrors,
	HttpLink,
	InMemoryCache,
} from '@apollo/client';
import { SetContextLink } from '@apollo/client/link/context';
import { ErrorLink } from '@apollo/client/link/error';
import { getUser } from '../auth/auth';
import { config } from '../config';
import { shopTenant, tenantHeaders, tenantToSend } from '../utilities/tenant';

/** Logs GraphQL and network errors, like the shop did with apollo-link-error. */
export const errorLink = new ErrorLink(({ error }) => {
	if (CombinedGraphQLErrors.is(error)) {
		error.errors.forEach(({ message, locations, path }) =>
			console.log(
				`[GraphQL error]: Message: ${message}, Location: ${JSON.stringify(
					locations,
				)}, Path: ${path}`,
			),
		);
	} else {
		console.log(`[Network error]: ${error}`);
	}
});

/**
 * Sends the shop's tenant as `Tenant-Id` (docs/multi-tenant/DESIGN.md §3.3). Read
 * for every request, so the page host and a ?tenant= link apply in the browser.
 */
export function tenantLink(getTenant: () => string | null = shopTenant) {
	return new SetContextLink((prevContext) => ({
		headers: { ...prevContext.headers, ...tenantHeaders(getTenant()) },
	}));
}

/**
 * Sends the customer's login token as `authorization: Bearer`, read for every request. The token
 * carries its own tenant (docs/multi-tenant/DESIGN.md §3.5), which is what `Tenant-Id` names next
 * to it (see createClient).
 */
export function authLink(getToken: () => string | undefined) {
	return new SetContextLink((prevContext) => {
		const token = getToken();

		return token
			? { headers: { ...prevContext.headers, authorization: `Bearer ${token}` } }
			: {};
	});
}

export function createClient(
	uri: string = config.gqlEndpoint,
	getTenant: () => string | null = shopTenant,
	// only a customer saved for the tenant the shop runs for has a token here (getUser)
	getToken: () => string | undefined = () => getUser(getTenant()).token,
): ApolloClient {
	return new ApolloClient({
		// Gatsby renders the pages at build time: no API calls there, the browser fetches
		ssrMode: typeof window === 'undefined',
		link: ApolloLink.from([
			errorLink,
			// with a token only its own tenant is named (tenantToSend)
			tenantLink(() => tenantToSend(getTenant(), getToken())),
			authLink(getToken),
			new HttpLink({ uri }),
		]),
		cache: new InMemoryCache(),
	});
}

export const client = createClient();

export default client;
