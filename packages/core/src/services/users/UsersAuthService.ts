import IService from '../IService';
import User from '@modules/server.common/entities/User';
import { createEverLogger } from '../../helpers/Log';
import { EntityService } from '@pyro/db-server/entity-service';
import { asyncListener, routerName } from '@pyro/io';
import { UsersService } from './UsersService';
import { NotInvitedError } from '@modules/server.common/errors/NotInvitedError';
import { IUserCreateObject } from '@modules/server.common/interfaces/IUser';
import { InvitesService } from '../invites';
import IUserAuthRouter, {
	AddableRegistrationInfo,
	IUserLoginResponse,
	IUserRegistrationInput,
} from '@modules/server.common/routers/IUserAuthRouter';
import { inject, injectable } from 'inversify';
import { AuthService, AuthServiceFactory } from '../auth';
import { env } from '../../env';
import Logger from 'bunyan';
import { stripProtectedFields } from '../stripProtectedFields';
import { throwIfInvalidGeoLocationWrite } from '../../helpers/geoLocation';
import { TenantContext } from '../../tenant/tenant-context';
import { assertOwnCustomer } from '../../helpers/ownCustomer';

/**
 * Customers Authentication Service
 * TODO: rename "Users" to "Customers"
 *
 * @export
 * @class UsersAuthService
 * @extends {EntityService<User>}
 * @implements {IUserAuthRouter}
 * @implements {IService}
 */
@injectable()
@routerName('user-auth')
export class UsersAuthService extends EntityService<User>
	implements IUserAuthRouter, IService {
	readonly DBObject: any = User;

	// TODO: why it's not in the settings and hardcoded to some default value here?
	private static IS_INVITES_SYSTEM_ON: boolean = false;

	protected readonly log: Logger = createEverLogger({
		name: 'userAuthService',
	});

	private readonly authService: AuthService<User>;

	constructor(
		private readonly usersService: UsersService,
		private readonly invitesService: InvitesService,
		@inject('Factory<AuthService>')
		private readonly authServiceFactory: AuthServiceFactory
	) {
		super();

		this.authService = this.authServiceFactory({
			role: 'user',
			Entity: User,
			saltRounds: env.USER_PASSWORD_BCRYPT_SALT_ROUNDS,
		});
	}

	/**
	 * Register Customer.
	 * Throw NotInvitedError if customer not invited and invites system enabled
	 *
	 *
	 * @param {IUserRegistrationInput} input
	 * @returns {Promise<User>}
	 * @memberof UsersAuthService
	 */
	@asyncListener()
	async register(input: IUserRegistrationInput): Promise<User> {
		throwIfInvalidGeoLocationWrite(input.user);

		if (
			UsersAuthService.IS_INVITES_SYSTEM_ON &&
			!(await this._isInvited(input.user))
		) {
			throw new NotInvitedError();
		}

		if (input.user.firstName === '') {
			delete input.user.firstName;
		}

		if (input.user.lastName === '') {
			delete input.user.lastName;
		}

		if (input.user.email === '') {
			delete input.user.email;
		}

		// a socket client sends the raw object: it never sets the tenant, hash,
		// ban / delete flags or the Stripe customer (stripProtectedFields)
		const user = await this.usersService.create({
			...(stripProtectedFields(input.user, { create: true }) as typeof input.user),
			...(input.password
				? {
						hash: await this.authService.getPasswordHash(
							input.password
						),
				  }
				: {}),
		});

		return user;
	}

	/**
	 * Registers a Customer (as `register`) and returns the login token of the
	 * record it just created. The token is signed for that new record only
	 * (AuthService.issueToken): no call can ask for a token for an id.
	 */
	@asyncListener()
	async registerWithToken(
		input: IUserRegistrationInput
	): Promise<IUserLoginResponse> {
		const user = await this.register(input);
		// the tenant of the new record (the shop's), never the default one by mistake
		const token = await this.authService.issueToken({
			id: user.id,
			tenantId: user.tenantId ?? TenantContext.tenantId() ?? undefined,
		});

		if (token == null) {
			throw new Error('The tenant of this shop is not active');
		}

		return { user, token };
	}

	/**
	 * Updates Customer password
	 *
	 * @param {User['id']} id
	 * @param {{ current: string; new: string }} password
	 * @returns {Promise<void>}
	 * @memberof UsersAuthService
	 */
	@asyncListener()
	async updatePassword(
		id: User['id'],
		password: { current: string; new: string }
	): Promise<void> {
		// stays open without a login (it needs the current password), but a
		// customer login changes its own password only
		assertOwnCustomer(id);

		await this.usersService.throwIfNotExists(id);
		await this.authService.updatePassword(id, password);
	}

	/**
	 * Update exited Customer with given registration details (email, password, etc)
	 *
	 * @param {User['id']} id
	 * @param {AddableRegistrationInfo} {
	 * 			email,
	 * 			password,
	 * 			firstName,
	 * 			lastName,
	 * 			phone
	 * 		}
	 * @returns {Promise<void>}
	 * @memberof UsersAuthService
	 */
	@asyncListener()
	async addRegistrationInfo(
		id: User['id'],
		{ email, password, firstName, lastName, phone }: AddableRegistrationInfo
	): Promise<void> {
		await this.usersService.throwIfNotExists(id);

		const user = await this.usersService.getCurrent(id);

		if (user.email == null && email) {
			throw new Error('To add password user must have email');
		}

		await this.authService.addPassword(id, password);

		await this.usersService.update(id, {
			...(email ? { email } : {}),
			...(firstName ? { firstName } : {}),
			...(lastName ? { lastName } : {}),
			...(phone ? { phone } : {}),
		});
	}

	/**
	 * Login Customer (returns user record and Auth token)
	 *
	 * @param {string} email
	 * @param {string} password
	 * @returns {(Promise<IUserLoginResponse | null>)}
	 * @memberof UsersAuthService
	 */
	@asyncListener()
	async login(
		email: string,
		password: string
	): Promise<IUserLoginResponse | null> {
		const res = await this.authService.login({ email }, password);

		if (!res || res.entity.isDeleted || res.entity.isBanned) {
			return null;
		}

		return {
			user: res.entity,
			token: res.token,
		};
	}

	/**
	 * Get current Registration settings (e.g. registrationRequiredOnStart)
	 * TODO: make async
	 *
	 * @memberof UsersAuthService
	 */
	@asyncListener()
	getRegistrationsSettings(): Promise<{
		registrationRequiredOnStart: boolean;
	}> {
		return new Promise<{ registrationRequiredOnStart: boolean }>(
			(resolve, reject) => {
				resolve({
					registrationRequiredOnStart:
						env.SETTINGS_REGISTRATIONS_REQUIRED_ON_START,
				});
			}
		);
	}

	private async _isInvited(
		userCreateObject: IUserCreateObject
	): Promise<boolean> {
		const inviteFindObject = {
			'geoLocation.countryId': userCreateObject.geoLocation.countryId,
			'geoLocation.city': userCreateObject.geoLocation.city,
			'geoLocation.streetAddress':
				userCreateObject.geoLocation.streetAddress,
			'geoLocation.house': userCreateObject.geoLocation.house,
			apartment: userCreateObject.apartment,
		};

		if (userCreateObject.geoLocation.postcode) {
			inviteFindObject['geoLocation.postcode'] =
				userCreateObject.geoLocation.postcode;
		}

		const invite = await this.invitesService.findOne(inviteFindObject);

		return invite != null;
	}
}
