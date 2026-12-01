import { inject, injectable } from 'inversify';
import { OrdersService } from '../orders';
import Warehouse from '@modules/server.common/entities/Warehouse';
import GeoLocation from '@modules/server.common/entities/GeoLocation';
import * as _ from 'lodash';
import Logger from 'bunyan';
import Order from '@modules/server.common/entities/Order';
import { createEverLogger } from '../../helpers/Log';
import { GeoLocationsWarehousesService } from './GeoLocationsWarehousesService';
import {
	WarehousesProductsService,
	WarehousesOrdersService,
	WarehousesService,
} from '../warehouses';
import {
	observableListener,
	routerName,
	serialization,
	asyncListener,
} from '@pyro/io';
import IGeoLocationOrdersRouter from '@modules/server.common/routers/IGeoLocationOrdersRouter';
import IGeoLocation from '@modules/server.common/interfaces/IGeoLocation';
import IService from '../IService';
import { ExistenceEventType } from '@pyro/db-server';
import { concat, exhaustMap, filter, first, share } from 'rxjs/operators';
import { of, from } from 'rxjs';
import OrderWarehouseStatus from '@modules/server.common/enums/OrderWarehouseStatus';
import OrderCarrierStatus from '@modules/server.common/enums/OrderCarrierStatus';
import DeliveryType from '@modules/server.common/enums/DeliveryType';
import { GeoLocationOrdersOptions } from './GeoLocationOrdersOptions';
import { ObjectId } from 'mongodb';
import { isObjectIdHexString } from '../../helpers/objectIds';
import CarriersService from '../carriers/CarriersService';
import { carrierLoginTakesNoNewOrders } from '../carriers/carrierTakesNoNewOrders';
import { TenantContext } from '../../tenant/tenant-context';

/**
 * The carrier's skipped order ids as ObjectIds for a `$nin`. A bad id already
 * stored on the carrier is left out, since `new ObjectId()` would throw on it
 * and break the whole work list.
 */
function skippedObjectIds(skippedOrderIds: string[]): ObjectId[] {
	return skippedOrderIds
		.filter(isObjectIdHexString)
		.map((id) => new ObjectId(id));
}

/**
 * Order fields a carrier work order search may match. The admin carrier
 * orders page searches by the customer's first name only.
 */
const WORK_SEARCH_KEYS = ['user.firstName'];

/**
 * The caller's search for the carrier work order queries, as an `$and` so it
 * can only narrow the nearby-store, status, delivery and skipped-order filters,
 * never replace them. A key outside WORK_SEARCH_KEYS is skipped, each value is
 * matched as plain text, and `isCancelled` is used only when it is a boolean.
 */
function workSearchMatch(
	byRegex?: { key: string; value: string }[],
	isCancelled?: boolean
): { $and?: object[] } {
	const filters: object[] = [];

	if (Array.isArray(byRegex)) {
		byRegex.forEach((s) => {
			if (s != null && WORK_SEARCH_KEYS.includes(s.key)) {
				filters.push({
					[s.key]: {
						$regex: _.escapeRegExp(String(s.value ?? '')),
						$options: 'i',
					},
				});
			}
		});
	}

	if (typeof isCancelled === 'boolean') {
		filters.push({ isCancelled });
	}

	return filters.length > 0 ? { $and: filters } : {};
}

@injectable()
@routerName('geo-location-orders')
export class GeoLocationsOrdersService
	implements IGeoLocationOrdersRouter, IService {
	protected readonly log: Logger = createEverLogger({
		name: 'geoLocationsOrdersService',
	});

	constructor(
		@inject(OrdersService) protected ordersService: OrdersService,
		@inject(WarehousesService)
		protected warehousesService: WarehousesService,
		@inject(GeoLocationsWarehousesService)
		protected geoLocationsWarehousesService: GeoLocationsWarehousesService,
		@inject(WarehousesProductsService)
		protected warehousesProductsService: WarehousesProductsService,
		@inject(WarehousesOrdersService)
		protected warehousesOrdersService: WarehousesOrdersService,
		@inject(CarriersService)
		protected carriersService: CarriersService
	) {}

	/**
	 * Whether the caller is offered no orders for work: a carrier login whose
	 * carrier is Blocked, inactive, missing or deleted
	 * (carrierLoginTakesNoNewOrders). Those orders carry the customer's name,
	 * phone and address, so this runs before any order is read. Admins (the
	 * admin carrier-orders page), the server's own calls and active carriers,
	 * Online or Offline, get the orders as before.
	 */
	private async offersNoWork(): Promise<boolean> {
		const actor = TenantContext.actor();

		if (actor?.role !== 'carrier') {
			return false;
		}

		const carrier = await this.carriersService.getCurrent(actor.id);

		return carrierLoginTakesNoNewOrders(carrier);
	}

	@observableListener()
	get(
		@serialization(
			(geoLocationParam: IGeoLocation) =>
				new GeoLocation(geoLocationParam)
		)
		geoLocation: GeoLocation,
		options: { populateWarehouse?: boolean; populateCarrier?: boolean } = {}
	) {
		// The stream answers again whenever a nearby store's order changes,
		// in the context of whoever changed it: check the caller of this call
		// (offersNoWork) each time, so a carrier blocked meanwhile gets nothing.
		const caller = TenantContext.capture();

		return of(null).pipe(
			concat(
				this.ordersService.existence.pipe(
					exhaustMap((existenceEvent) => {
						switch (existenceEvent.type as ExistenceEventType) {
							case ExistenceEventType.Created:
							case ExistenceEventType.Updated:
								if (existenceEvent.value != null) {
									return this.warehousesService
										.get(existenceEvent.value.warehouseId)
										.pipe(first());
								} else {
									return this.warehousesService
										.get('wrong')
										.pipe(first());
								}
							case ExistenceEventType.Removed:
								if (existenceEvent.lastValue != null) {
									return this.warehousesService
										.get(
											existenceEvent.lastValue.warehouseId
										)
										.pipe(first());
								} else {
									return this.warehousesService
										.get('wrong')
										.pipe(first());
								}
						}
					}),
					filter((warehouse) =>
						warehouse != null
							? GeoLocationsWarehousesService.isNearly(
									warehouse,
									geoLocation
							  )
							: true
					),
					share()
				)
			),
			exhaustMap(() =>
				from(
					TenantContext.run(caller, async () =>
						(await this.offersNoWork())
							? []
							: this._get(geoLocation, options)
					)
				)
			)
		);
	}

	@asyncListener()
	async getCountOfOrdersForWork(
		geoLocation: IGeoLocation,
		skippedOrderIds: string[] = [],
		searchObj?: { byRegex: Array<{ key: string; value: string }> }
	): Promise<number> {
		if (await this.offersNoWork()) {
			return 0;
		}

		const merchants = await this.geoLocationsWarehousesService.getMerchants(
			geoLocation,
			GeoLocationsWarehousesService.TrackingDistance,
			{ fullProducts: false, activeOnly: true }
		);

		const merchantsIds = merchants.map((m) => m._id.toString());

		const searchMatch = workSearchMatch(searchObj?.byRegex);

		const count = await this.ordersService.Model.aggregate([
			{
				$lookup: {
					from: 'warehouses',
					let: {
						wh: '$warehouse',
					},
					pipeline: [
						{
							$match: {
								$expr: {
									$eq: [
										{
											$toString: '$_id',
										},
										'$$wh',
									],
								},
							},
						},
						{
							$project: {
								carrierCompetition: {
									$cond: {
										if: {
											$eq: ['$carrierCompetition', true],
										},
										then:
											OrderCarrierStatus.CarrierSelectedOrder,
										else: OrderCarrierStatus.NoCarrier,
									},
								},
							},
						},
					],
					as: 'fromWH',
				},
			},
			{
				$unwind: {
					path: '$fromWH',
				},
			},
			{
				$match: {
					warehouse: { $in: merchantsIds },
					warehouseStatus: {
						$eq: OrderWarehouseStatus.PackagingFinished,
					},
					orderType: DeliveryType.Delivery,
					$expr: {
						$lte: ['$carrierStatus', '$fromWH.carrierCompetition'],
					},
					_id: {
						$nin: skippedObjectIds(skippedOrderIds),
					},
					...searchMatch,
				},
			},
		]);
		return count.length;
	}

	@asyncListener()
	async getOrdersForWork(
		geoLocation: IGeoLocation,
		skippedOrderIds: string[] = [],
		options: GeoLocationOrdersOptions,
		searchObj?: {
			isCancelled?: boolean;
			byRegex?: Array<{ key: string; value: string }>;
		}
	): Promise<Order[]> {
		// also getOrderForWork, which the GraphQL resolver answers with the
		// first of these orders: null when there is none
		if (await this.offersNoWork()) {
			return [];
		}

		const merchants = await this.geoLocationsWarehousesService.getMerchants(
			geoLocation,
			GeoLocationsWarehousesService.TrackingDistance,
			{ fullProducts: false, activeOnly: true }
		);

		const merchantsIds = merchants.map((m) => m._id.toString());

		const searchMatch = workSearchMatch(
			searchObj?.byRegex,
			searchObj?.isCancelled
		);

		const orders = await this.ordersService.Model.aggregate([
			{
				$lookup: {
					from: 'warehouses',
					let: {
						wh: '$warehouse',
					},
					pipeline: [
						{
							$match: {
								$expr: {
									$eq: [
										{
											$toString: '$_id',
										},
										'$$wh',
									],
								},
							},
						},
						{
							$project: {
								carrierCompetition: {
									$cond: {
										if: {
											$eq: ['$carrierCompetition', true],
										},
										then:
											OrderCarrierStatus.CarrierSelectedOrder,
										else: OrderCarrierStatus.NoCarrier,
									},
								},
							},
						},
					],
					as: 'fromWH',
				},
			},
			{
				$unwind: {
					path: '$fromWH',
				},
			},
			{
				$match: {
					warehouse: { $in: merchantsIds },
					warehouseStatus: {
						$eq: OrderWarehouseStatus.PackagingFinished,
					},
					orderType: DeliveryType.Delivery,
					$expr: {
						$lte: ['$carrierStatus', '$fromWH.carrierCompetition'],
					},
					_id: {
						$nin: skippedObjectIds(skippedOrderIds),
					},
					...searchMatch,
				},
			},
			{
				$sort: {
					_createdAt:
						options.sort &&
						options.sort.toLowerCase().includes('desc')
							? -1
							: 1,
				},
			},
		])
			.allowDiskUse(true)
			.skip(options.skip || 0)
			.limit(options.limit || 1)
			.exec();

		return orders.filter((o) => o !== null).map((o) => new Order(o));
	}

	/**
	 * Get Orders from Warehouses near the given location
	 *
	 * @private
	 * @param {GeoLocation} geoLocation
	 * @param {{ populateWarehouse?: boolean; populateCarrier?: boolean }} [options={}]
	 * @returns {Promise<Order[]>}
	 * @memberof GeoLocationsOrdersService
	 */
	private async _get(
		geoLocation: GeoLocation,
		options: { populateWarehouse?: boolean; populateCarrier?: boolean } = {}
	): Promise<Order[]> {
		// First we look up warehouses which can contain interesting orders because they are close enough to given location
		// Note: we can't embed warehouse location into order document itself,
		// because warehouses could MOVE in theory while we process order.
		// Next we will get all orders from founded warehouses

		const warehouses = await this.geoLocationsWarehousesService
			.get(geoLocation, { activeOnly: true })
			.pipe(first())
			.toPromise();

		this.log.info(
			{
				geoLocation,
				warehouses,
			},
			'warehouses by location'
		);

		const orders = _.flatten(
			await Promise.all(warehouses.map(async (warehouse: Warehouse): Promise<Order[]> => {
				const warehouseOrders = await this.warehousesOrdersService
					.get(warehouse.id, {
						populateCarrier: !!options.populateCarrier,
					})
					.pipe(first())
					.toPromise();

				if (options.populateWarehouse) {
					_.each(
						warehouseOrders,
						(order) => (order.warehouse = warehouse)
					);
				}

				this.log.info(
					{
						geoLocation,
						warehouseOrders,
						warehouse,
					},
					'orders by warehouse'
				);

				return warehouseOrders;
			}))
		);

		this.log.info(
			{
				geoLocation,
				orders,
			},
			'orders by warehouses'
		);

		return orders;
	}
}
