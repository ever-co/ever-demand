import { shopTenant } from '../utilities/tenant';

/** The signed-up customer and the chosen locale, kept in localStorage. */
export interface StoredUser {
	id?: string;
	token?: string;
	/**
	 * The tenant the shop ran for when the customer signed up (`shopTenant()`, null for none).
	 * The customer and the token belong to that tenant only.
	 */
	tenant?: string | null;
}

export const isBrowser = () => typeof window !== 'undefined';

/**
 * The saved customer of the tenant the shop runs for now. A customer saved for another tenant
 * (the shop was opened with a `?tenant=` link of another one) is not returned, so its id and token
 * are neither shown nor sent there: the visitor signs up in this tenant. It stays saved, and
 * comes back with the tenant it belongs to. A customer saved without a tenant (before this
 * field) is returned as before.
 */
export const getUser = (currentTenant: string | null = shopTenant()): StoredUser => {
	if (!isBrowser()) {
		return {};
	}
	try {
		const user: StoredUser =
			JSON.parse(window.localStorage.getItem('user') || '{}') || {};

		if (
			user.tenant !== undefined &&
			(user.tenant ?? null) !== (currentTenant ?? null)
		) {
			return {};
		}

		return user;
	} catch {
		return {};
	}
};

export const setUser = (user: StoredUser): StoredUser => {
	if (isBrowser()) {
		window.localStorage.setItem('user', JSON.stringify(user));
	}
	return user;
};

export const DEFAULT_LOCALE = 'en-US';

export const getlocale = (): string =>
	(isBrowser() && window.localStorage.getItem('locale')) || DEFAULT_LOCALE;

export const setlocale = (locale: string): string => {
	if (isBrowser()) {
		window.localStorage.setItem('locale', locale);
	}
	return locale;
};

/**
 * A signed-up customer of this shop: its id and its login token. Customer data needs the token
 * (T-3084), so a customer saved before the shops got one (an id only) signs up again.
 */
export const isLoggedIn = () => {
	const { id, token } = getUser();
	return !!id && !!token;
};

export const logout = (callback: () => void) => {
	setUser({});
	callback();
};

const auth = {
	isBrowser,
	getUser,
	setUser,
	getlocale,
	setlocale,
	isLoggedIn,
	logout,
};

export default auth;
