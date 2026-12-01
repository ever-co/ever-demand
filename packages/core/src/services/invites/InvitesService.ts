import Logger from 'bunyan';
import { injectable } from 'inversify';
import Utils from '@modules/server.common/utils';
import { createEverLogger } from '../../helpers/Log';
import Invite from '@modules/server.common/entities/Invite';
import { DBService, ExistenceEventType } from '@pyro/db-server';
import { IInviteCreateObject } from '@modules/server.common/interfaces/IInvite';
import IEnterByCode from '@modules/server.common/interfaces/IEnterByCode';
import IEnterByLocation from '@modules/server.common/interfaces/IEnterByLocation';
import IStreetLocation from '@modules/server.common/interfaces/IStreetLocation';
import { Observable } from 'rxjs';
import IInviteRouter from '@modules/server.common/routers/IInviteRouter';
import { asyncListener, observableListener, routerName } from '@pyro/io';
import IService from '../IService';
import { of, from } from 'rxjs';
import {
	concat,
	exhaustMap,
	filter,
	map,
	first,
	switchMap,
} from 'rxjs/operators';
import _ = require('lodash');
import { env } from '../../env';
import { IGeoLocationCreateObject } from '@modules/server.common/interfaces/IGeoLocation';
import { IInviteRequestCreateObject } from '@modules/server.common/interfaces/IInviteRequest';
import { faker } from '@faker-js/faker';
import { Country } from '@modules/server.common/entities/GeoLocation';
import IPagingOptions from '@modules/server.common/interfaces/IPagingOptions';
import { ILocation } from '@modules/server.common/interfaces/IGeoLocation';
import { stripProtectedFields } from '../stripProtectedFields';

/*
 * `getByCode` and `getByLocation` are public (socket.io and GraphQL) and the
 * socket listeners get the caller's JSON as it is. An operator object where a
 * string belongs, such as `{ $ne: '' }`, would match any invite and hand out
 * its code and the customer's address, or the nearest invite without knowing
 * its code. Only the expected scalar shapes are looked up, each value with
 * `$eq`.
 */

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
	typeof value === 'number' && Number.isFinite(value);

/** The code and the caller's point of a code lookup, or null when not of that shape. */
function checkEnterByCode(
	info: unknown,
): { inviteCode: string; location: ILocation } | null {
	if (!isObject(info) || typeof info.inviteCode !== 'string') {
		return null;
	}

	const coordinates = isObject(info.location)
		? info.location.coordinates
		: undefined;

	if (
		!Array.isArray(coordinates) ||
		coordinates.length !== 2 ||
		!coordinates.every(isFiniteNumber)
	) {
		return null;
	}

	return {
		inviteCode: info.inviteCode,
		location: {
			type: 'Point',
			coordinates: [coordinates[0], coordinates[1]],
		},
	};
}

/** The address of a location lookup, or null when not of that shape. */
function checkEnterByLocation(info: unknown): {
	countryId: number;
	city: string;
	streetAddress: string;
	house: string;
	apartment: string;
	postcode: string | null;
} | null {
	if (!isObject(info)) {
		return null;
	}

	const { city, streetAddress, house, apartment, postcode } = info;

	// a number, or its digits: the shop-web country select sends a string
	const countryId = isFiniteNumber(info.countryId)
		? info.countryId
		: typeof info.countryId === 'string' && /^\d+$/.test(info.countryId)
			? Number(info.countryId)
			: null;

	if (
		countryId === null ||
		typeof city !== 'string' ||
		typeof streetAddress !== 'string' ||
		typeof house !== 'string' ||
		typeof apartment !== 'string' ||
		(postcode != null && typeof postcode !== 'string')
	) {
		return null;
	}

	return {
		countryId,
		city,
		streetAddress,
		house,
		apartment,
		postcode: typeof postcode === 'string' ? postcode : null,
	};
}

@injectable()
@routerName('invite')
export class InvitesService extends DBService<Invite>
	implements IInviteRouter, IService {
	protected readonly log: Logger = createEverLogger({
		name: 'invitesService',
	});

	public readonly DBObject: any = Invite;

	protected _invitedStreetLocations: Observable<IStreetLocation[]>;

	private static readonly InviteWorkingDistance = 50000;

	constructor() {
		super();

		this._invitedStreetLocations = of(null).pipe(
			concat(this.existence),
			exhaustMap(() => this._getInvitedStreetLocations())
		);
	}

	@observableListener()
	get(id: string) {
		return super.get(id).pipe(
			map(async (invite) => {
				await this.throwIfNotExists(id);
				return invite;
			}),
			switchMap((invite) => {
				return invite;
			})
		);
	}

	@observableListener()
	getInvitedStreetLocations() {
		return this._invitedStreetLocations;
	}

	@asyncListener()
	create(invite: IInviteCreateObject): Promise<Invite> {
		// a public listener (open shops): server-side fields are never taken from the caller
		const input = stripProtectedFields(invite, {
			create: true,
		}) as IInviteCreateObject;

		if (!input.code) {
			input.code = Utils.getRandomInt(1001, 9999) + '';
		}
		return super.create(input);
	}

	@asyncListener()
	getInvitesSettings(): Promise<{ isEnabled: boolean }> {
		return new Promise<{ isEnabled: boolean }>((resolve, reject) => {
			resolve({ isEnabled: env.SETTING_INVITES_ENABLED });
		});
	}

	/**
	 * Get Invite by Code
	 * Warning: can emit null on start!
	 *
	 * @param {IEnterByCode} info
	 * @returns {(Observable<Invite | null>)}
	 * @memberof InvitesService
	 */
	@observableListener()
	getByCode(info: IEnterByCode): Observable<Invite | null> {
		const input = checkEnterByCode(info);

		if (input === null) {
			// e.g. an operator object in place of the code: no lookup
			return of(null);
		}

		const { inviteCode, location } = input;

		const findObject = {
			code: { $eq: inviteCode },
		};

		if (inviteCode !== env.FAKE_INVITE_CODE.toString()) {
			findObject['geoLocation.loc'] = {
				$near: {
					$geometry: {
						type: 'Point',
						coordinates: location.coordinates,
					},
					$maxDistance: InvitesService.InviteWorkingDistance, // 50Km distance for testing only!
				},
			};
		}

		return from(
			this.findOne({ ...findObject, isDeleted: { $eq: false } })
		).pipe(
			concat(
				this.existence.pipe(
					filter(
						(event) => event.type !== ExistenceEventType.Removed
					),
					map((event) => event.value as Invite),
					filter((invite) => {
						return (
							Utils.getLocDistance(
								invite.geoLocation.loc,
								location,
							) *
								1000 <= // km -> meters (InviteWorkingDistance is in meters)
								InvitesService.InviteWorkingDistance &&
							invite.code === inviteCode
						);
					})
				)
			)
		);
	}

	/**
	 * Get Invite by Customer Location
	 *
	 * @param {IEnterByLocation} info
	 * @returns {(Observable<Invite | null>)}
	 * @memberof InvitesService
	 */
	@observableListener()
	getByLocation(info: IEnterByLocation): Observable<Invite | null> {
		const address = checkEnterByLocation(info);

		if (address === null) {
			// e.g. operator objects in place of the address: no lookup
			return of(null);
		}

		const findObject = {
			'geoLocation.city': { $eq: address.city },
			'geoLocation.streetAddress': { $eq: address.streetAddress },
			'geoLocation.house': { $eq: address.house },
			'geoLocation.countryId': { $eq: address.countryId },
			apartment: { $eq: address.apartment },
		};

		if (address.postcode != null) {
			findObject['geoLocation.postcode'] = { $eq: address.postcode };
		}

		return from(
			this.findOne({ ...findObject, isDeleted: { $eq: false } })
		).pipe(
			concat(
				this.existence.pipe(
					filter(
						(event) => event.type !== ExistenceEventType.Removed
					),
					map((event) => event.value as Invite),
					filter((invite) => {
						return (
							invite.geoLocation.city === address.city &&
							invite.geoLocation.streetAddress ===
								address.streetAddress &&
							invite.geoLocation.house === address.house &&
							invite.geoLocation.countryId ===
								address.countryId &&
							invite.apartment === address.apartment
						);
					})
				)
			)
		);
	}

	@asyncListener()
	async getInvites(
		findInput: any,
		pagingOptions: IPagingOptions
	): Promise<any> {
		const sortObj = {};
		if (pagingOptions.sort) {
			sortObj[pagingOptions.sort.field] = pagingOptions.sort.sortBy;
		}

		return this.Model.find({
			...findInput,
			isDeleted: { $eq: false },
		})
			.sort(sortObj)
			.skip(pagingOptions.skip)
			.limit(pagingOptions.limit)
			.lean()
			.exec();
	}

	async throwIfNotExists(inviteId: string) {
		const invite = await super.get(inviteId).pipe(first()).toPromise();

		if (!invite || invite.isDeleted) {
			throw Error(`Invite with id '${inviteId}' does not exists!`);
		}
	}

	/**
	 * Generates Fake Invites, connected to Fake Invite Requests
	 * TODO: rename, make async and add 1000 as parameter. Move to separate Fake Data service
	 *
	 * @param {number} defaultLng
	 * @param {number} defaultLat
	 * @memberof InvitesService
	 */
	generate1000InvitesConnectedToInviteRequests(
		defaultLng: number,
		defaultLat: number
	): {
		invitesRequestsToCreate: IInviteRequestCreateObject[];
		invitesToCreate: IInviteCreateObject[];
	} {
		const invitesToCreate: IInviteCreateObject[] = [];
		const invitesRequestsToCreate: IInviteRequestCreateObject[] = [];

		let inviteCount = 1;

		while (inviteCount <= 1000) {
			const apartment: string = `${inviteCount}`;
			const houseNumber = `${inviteCount}`;
			const geoLocation: IGeoLocationCreateObject = this._getInviteGeoLocationCreateObj(
				houseNumber,
				defaultLng,
				defaultLat
			);

			invitesRequestsToCreate.push({
				apartment,
				geoLocation,
				isInvited: true,
				invitedDate: new Date(),
			});

			invitesToCreate.push({
				code: `${999 + inviteCount}`,
				apartment,
				geoLocation,
			});

			inviteCount += 1;
		}

		return {
			invitesRequestsToCreate,
			invitesToCreate,
		};
	}

	private _getInviteGeoLocationCreateObj(
		houseNumber: string,
		defaultLng: number,
		defaultLat: number
	): IGeoLocationCreateObject {
		// TODO: make TSlint happy
		// tslint:disable-next-line:no-object-literal-type-assertion
		return {
			countryId: faker.number.int({ min: 0, max: Country.ZW }) as Country,
			city: faker.location.city(),
			house: houseNumber,
			loc: {
				type: 'Point',
				coordinates: [defaultLng, defaultLat],
			},
			streetAddress: faker.location.streetAddress(),
		} as IGeoLocationCreateObject;
	}

	private async _getInvitedStreetLocations(): Promise<IStreetLocation[]> {
		const results = await this.Model.aggregate()
			.group({
				_id: {
					streetAddress: '$geoLocation.streetAddress',
					city: '$geoLocation.city',
					country: '$geoLocation.countryId',
				},
			})
			.exec();

		return _.map(results, (result: { _id: IStreetLocation }) => result._id);
	}
}
