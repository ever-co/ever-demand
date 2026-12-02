import { gql } from '@apollo/client';
import type { TypedDocumentNode } from '@graphql-typed-document-node/core';
import type { UserCreateInput } from '../gql/graphql';

export type MakeUserMutationVariables = {
	user: UserCreateInput;
	password: string;
};

/** The new customer and the login token the shop sends in its next requests. */
export type MakeUserMutation = {
	registerUserWithToken: { token: string; user: { id: string } };
};

/**
 * Registers the customer and returns the login token with it (`registerUserWithToken`), so the
 * shop can send it as `authorization: Bearer` (src/apollo/client.ts).
 */
export const CreateUser: TypedDocumentNode<
	MakeUserMutation,
	MakeUserMutationVariables
> = gql`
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
`;
