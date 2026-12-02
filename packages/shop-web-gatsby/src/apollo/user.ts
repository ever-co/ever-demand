import { gql } from '../gql';

/**
 * Registers the customer and returns the login token with it (`registerUserWithToken`), so the
 * shop can send it as `authorization: Bearer` (src/apollo/client.ts). Typed by `pnpm codegen`.
 */
export const CreateUser = gql(`
	mutation MakeUser($user: UserCreateInput!, $password: String!) {
		registerUserWithToken(
			registerInput: { user: $user, password: $password }
		) {
			token
			user {
				id
			}
		}
	}
`);
