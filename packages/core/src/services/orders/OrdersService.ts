import Logger from 'bunyan';
import { inject, injectable, LazyServiceIdentifier } from 'inversify';
import { env } from '../../env';
import { WarehousesService, WarehousesProductsService } from '../warehouses';
import { assertValidOrderProductCounts } from '../warehouses/orderProductCount';
import {
	increaseOrderSoldCounts,
	OrderStockLine,
	putOrderStockBack,
	takeOrderStock,
} from '../warehouses/orderStock';
import { toStripeAmountInCents } from './stripeAmount';
import {
	resolveStripeCurrency,
	stripeChargeIdempotencyKey,
} from './stripeCurrency';
import { createEverLogger } from '../../helpers/Log';
import OrderCarrierStatus from '@modules/server.common/enums/OrderCarrierStatus';
import OrderWarehouseStatus from '@modules/server.common/enums/OrderWarehouseStatus';
import { UsersService } from '../users';
import Order from '@modules/server.common/entities/Order';
import { DBService, ExistenceEventType } from '@pyro/db-server';
import {
	default as IOrder,
	IOrderCreateObject,
} from '@modules/server.common/interfaces/IOrder';
import CarriersService from '../carriers/CarriersService';
import IOrderRouter, {
	ORDER_ALREADY_PAID_ERROR,
	STRIPE_CURRENCY_CHANGED_ERROR,
} from '@modules/server.common/routers/IOrderRouter';
import { asyncListener, observableListener, routerName } from '@pyro/io';
import IService from '../IService';
import {
	concatMap,
	exhaustMap,
	first,
	switchMap,
	map,
	takeWhile,
} from 'rxjs/operators';
import { carrierLoginTakesNoNewOrders } from '../carriers/carrierTakesNoNewOrders';
import { assertOwnStore } from '../../helpers/storeCustomer';
import { v1 as uuid } from 'uuid';
import OrderProduct from '@modules/server.common/entities/OrderProduct';
import { IOrderProductCreateObject } from '@modules/server.common/interfaces/IOrderProduct';
import _ = require('lodash');
import Product from '@modules/server.common/entities/Product';
import Warehouse, {
	WithFullProducts,
} from '@modules/server.common/entities/Warehouse';
import OrderStatus from '@modules/server.common/enums/OrderStatus';
import DeliveryType from '@modules/server.common/enums/DeliveryType';
import User from '@modules/server.common/entities/User';
import { ProductsService } from '../../services/products';
import { defer, from, Observable } from 'rxjs';
import {
	assertOrderAccess,
	ORDER_CUSTOMER_ONLY,
	ORDER_PARTIES,
	ORDER_NOT_ALLOWED_MESSAGE,
	ORDER_READERS,
	OrderParties,
} from '../../helpers/orderAccess';
import Stripe from 'stripe';
import { createStripeClient } from '../../helpers/stripe';
import { assertCardPaymentsAvailable } from '../../tenant/card-payments';
import { TenantContext } from '../../tenant/tenant-context';
import {
	assertCarrierStatusTransition,
	assertOrderCanBeCancelled,
	assertOrderProductsCanChange,
	assertWarehouseStatusTransition,
	cancellableOrderFilter,
	carrierStatusReadFilter,
	notCancelledOrderFilter,
	productsCanChangeOrderFilter,
	warehouseStatusReadFilter,
} from './orderStatusTransitions';
import { orderCompletionFilters } from './orderCompletionFilters';
import { findOrderProductForComment } from './orderProductComment';

/**
 * A cancelled order was put back in stock and may be refunded:
 * it must not become delivered or paid afterwards.
 */
function orderIsCancelledError(orderId: string): Error {
	return new Error(
		`Order ${orderId} is cancelled, so its status can not change!`
	);
}

/**
 * Named ORDER_ALREADY_PAID_ERROR, so the shop says the order is paid
 * instead of that the payment failed.
 */
function orderIsAlreadyPaidError(): Error {
	const error = new Error('Order is already paid');
	error.name = ORDER_ALREADY_PAID_ERROR;
	return error;
}

/**
 * Stock of an order is only ever taken from or put back into the store of the order.
 */
function assertOrderStore(order: Order, warehouseId: Warehouse['id']): void {
	if (warehouseId !== order.warehouseId) {
		throw new Error(
			`Order ${order.id} belongs to another store, not to the store ${warehouseId}!`
		);
	}
}

/**
 * A store login changes its own store's orders only: for calls that name the
 * order but not its store, the order must be one of the store of the login
 * (TenantContext). Admins, the other roles and the server's own calls (no
 * login) keep their access.
 */
function assertOwnStoreOrder(order: Order): void {
	const actor = TenantContext.actor();

	if (actor?.role === 'warehouse' && actor.id !== order.warehouseId) {
		throw new Error(
			`Not allowed: order ${order.id} belongs to another store`,
		);
	}
}

/**
 * A carrier login changes the orders it carries only: the carrier of the
 * order must be the login (TenantContext), so an order without a carrier is
 * refused too. Admins, store logins (assertOwnStoreOrder) and the server's
 * own calls (no login) keep their access.
 */
function assertOwnCarrierOrder(order: Order): void {
	const actor = TenantContext.actor();

	if (actor?.role === 'carrier' && actor.id !== order.carrierId) {
		throw new Error(
			`Not allowed: order ${order.id} is not this carrier's order`,
		);
	}
}

/**
 * A carrier status needs a carrier: DeliveryCompleted marks the order paid
 * and counts a delivery for its carrier.
 */
function orderHasNoCarrierError(orderId: string): Error {
	return new Error(
		`Order ${orderId} has no carrier, so its carrier status can not change!`
	);
}

/**
 * Another call (a retry, a double tap, the carrier and an admin) changed the
 * status after this call read it and checked its transition against it.
 */
function statusChangedMeanwhileError(
	orderId: string,
	status: 'carrier' | 'store'
): Error {
	return new Error(
		`Order ${orderId} changed its ${status} status meanwhile, so its ${status} status did not change!`
	);
}

@injectable()
@routerName('order')
export class OrdersService extends DBService<Order>
	implements IOrderRouter, IService {
	public readonly DBObject: any = Order;

	// TODO: this and other Stripe related things should be inside separate Payments Service
	private _stripe?: Stripe;

	// Created on first use: Stripe refuses an empty key, and the API must
	// still start without STRIPE_SECRET_KEY (card payments then fail).
	// Only the platform tenant takes card payments on the platform's Stripe
	// account (tenant/card-payments.ts).
	private get stripe(): Stripe {
		assertCardPaymentsAvailable();
		this._stripe ??= createStripeClient(env.STRIPE_SECRET_KEY);
		return this._stripe;
	}

	protected readonly log: Logger = createEverLogger({
		name: 'ordersService',
	});

	static readonly FindObjects = orderCompletionFilters;

	constructor(
		@inject(new LazyServiceIdentifier(() => WarehousesService))
		protected warehousesService: WarehousesService,
		@inject(new LazyServiceIdentifier(() => UsersService))
		protected usersService: UsersService,
		@inject(new LazyServiceIdentifier(() => CarriersService))
		protected carriersService: CarriersService,
		@inject(new LazyServiceIdentifier(() => WarehousesProductsService))
		protected warehousesProductsService: WarehousesProductsService,
		@inject(new LazyServiceIdentifier(() => WarehousesService))
		protected _storesService: WarehousesService,
		@inject(new LazyServiceIdentifier(() => ProductsService))
		protected _productsService: ProductsService
	) {
		super();
	}

	async generateOrdersPerEachCustomer(customers: any[]): Promise<void> {
		const stores = await this._storesService.findAll({
			_id: 1,
			products: 1,
		});

		const products = await this._productsService.findAll();

		const orders: IOrderCreateObject[] = [];

		customers.forEach((customer, index) => {
			const storeId = stores[index % stores.length]._id;
			const product1Price = Math.round(Math.random() * 99);
			const product2Price = Math.round(Math.random() * 99);

			orders.push({
				products: [
					{
						count: 2,
						isManufacturing: true,
						isCarrierRequired: true,
						isDeliveryRequired: true,
						price: product1Price,
						initialPrice: product1Price,
						product: products[index % products.length],
					},
					{
						count: 2,
						isManufacturing: true,
						isCarrierRequired: true,
						isDeliveryRequired: true,
						price: product2Price,
						initialPrice: product2Price,
						product: products[(index + 1) % products.length],
					},
				],
				user: customer,
				warehouse: storeId,
				orderNumber: index,
			});
		});

		await this.Model.insertMany(orders);
	}

	/**
	 * Follows an order. A customer, store or carrier login reads the orders
	 * it takes part in only (its customer, its store, its assigned carrier,
	 * and for a carrier that takes new orders also an order offered for work,
	 * i.e. without a carrier: the carrier app opens it before taking it);
	 * admins and the server's own calls read any. An order that is not there
	 * gets the answer of an order of somebody else (T-3089).
	 *
	 * The login is checked when the call starts and again on every later
	 * emission, with the login of the call: a carrier that gave the order back
	 * or lost it to another carrier gets nothing more, and the stream ends.
	 */
	@observableListener()
	get(
		id: Order['id'],
		options: { populateWarehouse?: boolean; populateCarrier?: boolean } = {}
	): Observable<Order> {
		// later emissions come from other calls' events, in their context
		const caller = TenantContext.capture();

		return defer(() =>
			TenantContext.run(caller, () => this._throwIfNotReadable(id))
		).pipe(
			switchMap(() =>
				this._follow(id, options).pipe(
					concatMap((order) =>
						from(
							TenantContext.run(caller, async () => ({
								order,
								readable: await this._mayRead(order),
							}))
						)
					),
					takeWhile(({ readable }) => readable),
					map(({ order }) => order)
				)
			)
		);
	}

	/**
	 * Whether the login of the call may read the order (see `get`). Only a
	 * refusal ends the stream: a lookup that failed (the database) is passed
	 * on as an error, so a carrier is not told it lost an order it still has.
	 */
	private async _mayRead(order: Order | null): Promise<boolean> {
		try {
			await this._assertMayRead(order);
			return true;
		} catch (err) {
			if ((err as Error)?.message === ORDER_NOT_ALLOWED_MESSAGE) {
				return false;
			}

			throw err;
		}
	}

	/**
	 * Throws unless the login may read the order: see ORDER_READERS, and an
	 * order offered for work (`_isOfferedForWork`) for a carrier login whose
	 * carrier takes new orders (not blocked, inactive or deleted: the work
	 * lists refuse it too, GeoLocationsOrdersService).
	 */
	private async _assertMayRead(order: Order | null): Promise<void> {
		try {
			// its customer, its store, its assigned carrier, admins: no lookup
			assertOrderAccess(order, ORDER_READERS);
			return;
		} catch (refused) {
			const actor = TenantContext.actor();

			if (
				actor?.role !== 'carrier' ||
				order == null ||
				!(await this._isOfferedForWork(order)) ||
				carrierLoginTakesNoNewOrders(
					await this.carriersService.getCurrent(actor.id)
				)
			) {
				throw refused;
			}
		}
	}

	/**
	 * Whether carriers are offered the order for work, as the carrier app's
	 * work list offers it (GeoLocationsOrdersService.getOrdersForWork) and
	 * CarriersOrdersService.selectedForDelivery lets a carrier login take it:
	 * a delivery order, not cancelled, that its active store packed, which has
	 * no carrier yet or, in a store where carriers compete, was only selected
	 * by one. Any other order (not packed yet, takeaway, picked up, of an
	 * inactive store) is no carrier's to read but its own carrier's.
	 */
	private async _isOfferedForWork(order: Order): Promise<boolean> {
		const competing =
			order.carrierStatus === OrderCarrierStatus.CarrierSelectedOrder;

		if (
			order.isDeleted ||
			order.isCancelled ||
			order.orderType !== DeliveryType.Delivery ||
			order.warehouseStatus !== OrderWarehouseStatus.PackagingFinished ||
			(order.carrierStatus !== OrderCarrierStatus.NoCarrier && !competing)
		) {
			return false;
		}

		const store = await this.warehousesService.getCurrent(order.warehouseId);

		return (
			store != null &&
			store.isActive === true &&
			!store.isDeleted &&
			(!competing || store.carrierCompetition === true)
		);
	}

	/** `_throwIfNotExists` for reads: the order must be readable for the login (see `get`). */
	private async _throwIfNotReadable(orderId: string): Promise<void> {
		const order = await super.get(orderId).pipe(first()).toPromise();
		const exists = !!order && !order.isDeleted;

		await this._assertMayRead(exists ? order : null);

		if (!exists) {
			throw Error(`Order with id '${orderId}' does not exists!`);
		}
	}

	private _follow(
		id: Order['id'],
		options: { populateWarehouse?: boolean; populateCarrier?: boolean }
	): Observable<Order> {
		if (options.populateCarrier || options.populateWarehouse) {
			return super.get(id).pipe(
				map(async (order) => {
					await this._throwIfNotExists(id);
					return order;
				}),
				switchMap((order) => order),
				exhaustMap(() => this._get(id, options))
			);
		} else {
			return super.get(id).pipe(
				map(async (order) => {
					await this._throwIfNotExists(id);
					return order;
				}),
				switchMap((order) => order)
			);
		}
	}

	@asyncListener()
	async updateCarrierStatus(
		orderId: Order['id'],
		status: OrderCarrierStatus
	): Promise<Order> {
		await this._throwIfNotExists(orderId);

		// Not every status can follow any other: e.g. an order in status 3 cannot move back to status 2
		const currentOrder = await this._get(orderId);

		// a store login reaches this listener too (socket order.updateCarrierStatus)
		assertOwnStoreOrder(currentOrder);
		// a carrier login (socket, or GraphQL updateOrderCarrierStatus) on the
		// orders it carries only
		assertOwnCarrierOrder(currentOrder);

		if (currentOrder.isCancelled) {
			throw orderIsCancelledError(orderId);
		}

		// Refused before anything is written, and before the idempotent
		// branch below, so a retry is refused too
		const carrierId = currentOrder.carrierId;

		if (carrierId == null) {
			throw orderHasNoCarrierError(orderId);
		}

		const currentStatus =
			currentOrder.carrierStatus ?? OrderCarrierStatus.NoCarrier;
		assertCarrierStatusTransition(currentStatus, status);

		if (currentStatus === status) {
			// idempotent retry: nothing to write and no side effects to repeat
			return currentOrder;
		}

		try {
			const updateObj: any = { carrierStatus: status };

			if (status === OrderCarrierStatus.DeliveryCompleted) {
				updateObj.isPaid = true;
				updateObj.deliveryTime = Date.now();
			}

			if (
				status === OrderCarrierStatus.CarrierStartDelivery ||
				status === OrderCarrierStatus.CarrierPickedUpOrder
			) {
				updateObj.startDeliveryTime = Date.now();
			}

			const finishedProcessingStatuses = [
				OrderCarrierStatus.ClientRefuseTakingOrder,
				OrderCarrierStatus.DeliveryCompleted,
				OrderCarrierStatus.IssuesDuringDelivery,
			];
			if (finishedProcessingStatuses.includes(status)) {
				updateObj.finishedProcessingTime = Date.now();
				// Nothing is left to deliver: no time estimate either.
				updateObj.deliveryTimeEstimate = 0;
			}

			// Matches nothing when a cancel, a cancelDelivery, another
			// carrier or another status change landed after the checks above
			const order = await this._updateIfMatches(
				orderId,
				{
					...notCancelledOrderFilter,
					carrier: carrierId,
					...carrierStatusReadFilter(currentStatus),
				},
				updateObj
			);

			if (order == null) {
				const latest = await this.getCurrent(orderId);

				if (latest?.isCancelled) {
					throw orderIsCancelledError(orderId);
				}

				if (latest == null || latest.carrierId !== carrierId) {
					throw new Error(
						`Order ${orderId} now has another carrier or none, so its carrier status did not change!`
					);
				}

				if (
					(latest.carrierStatus ?? OrderCarrierStatus.NoCarrier) ===
					status
				) {
					// another call wrote this status after the read: the
					// order is where this call takes it, and that call
					// counted the delivery
					return latest;
				}

				throw statusChangedMeanwhileError(orderId, 'carrier');
			}

			// only the call whose write matched counts the delivery
			if (status === OrderCarrierStatus.DeliveryCompleted) {
				await this.carriersService.increaseNumberOfDeliveries(
					carrierId,
					1
				);
			}

			return order;
		} catch (err) {
			this.log.error(err);
			throw err;
		}
	}

	@asyncListener()
	async updateWarehouseStatus(
		orderId: Order['id'],
		status: OrderWarehouseStatus
	): Promise<Order> {
		await this._throwIfNotExists(orderId);

		const currentOrder = await this._get(orderId);

		assertOwnStoreOrder(currentOrder);

		if (currentOrder.isCancelled) {
			throw orderIsCancelledError(orderId);
		}

		const currentStatus =
			currentOrder.warehouseStatus ?? OrderWarehouseStatus.NoStatus;
		assertWarehouseStatusTransition(currentStatus, status);

		if (currentStatus === status) {
			// idempotent retry: nothing to write and no side effects to repeat
			return currentOrder;
		}

		const updateObj: any = { warehouseStatus: status };
		const finishedProcessingStatuses = [
			OrderWarehouseStatus.PackagingFailed,
			OrderWarehouseStatus.AllocationFailed,
		];
		if (finishedProcessingStatuses.includes(status)) {
			updateObj.finishedProcessingTime = Date.now();
		}
		if (status === OrderWarehouseStatus.GivenToCustomer) {
			updateObj.isPaid = true;
			updateObj.finishedProcessingTime = Date.now();
		}

		// Matches nothing when a cancel or another status change landed
		// after the checks above
		const order = await this._updateIfMatches(
			orderId,
			{
				...notCancelledOrderFilter,
				...warehouseStatusReadFilter(currentStatus),
			},
			updateObj
		);

		if (order == null) {
			const latest = await this.getCurrent(orderId);

			if (latest == null || latest.isCancelled) {
				throw orderIsCancelledError(orderId);
			}

			if (
				(latest.warehouseStatus ?? OrderWarehouseStatus.NoStatus) ===
				status
			) {
				// another call wrote this status after the read: the order
				// is where this call takes it
				return latest;
			}

			throw statusChangedMeanwhileError(orderId, 'store');
		}

		return order;
	}

	/**
	 * Currency of card charges, so a shop shows the same currency in its
	 * card popup as the one the card is charged in
	 *
	 * @returns {Promise<string>} lower-case code, e.g. `usd` (`ils` when
	 * STRIPE_CURRENCY is unset)
	 * @memberof OrdersService
	 */
	@asyncListener()
	getStripeCurrency(): Promise<string> {
		// A throw in then() rejects the promise instead of escaping
		return Promise.resolve().then(() =>
			resolveStripeCurrency(env.STRIPE_CURRENCY)
		);
	}

	/**
	 * Pay with Stripe for given order with given CC, in the currency set
	 * by STRIPE_CURRENCY (`ils` when unset). When the customer already has a
	 * charge for the order that succeeded and was not refunded, e.g. one
	 * whose answer was lost, the order is paid with it and no card is charged.
	 * When the charge or the paid write fails on an order cancelled meanwhile,
	 * the charges Stripe made for it are refunded before the error is rethrown.
	 * TODO: move to separate Payments Service
	 *
	 * @param {Order['id']} orderId
	 * @param {string} cardId CC Id which will be used to pay
	 * @param {string} [shownCurrency] currency the shop showed the customer,
	 * e.g. in its card popup. The charge is refused when it differs from the
	 * configured one.
	 * @returns {Promise<Order>}
	 * @memberof OrdersService
	 */
	@asyncListener()
	async payWithStripe(
		orderId: Order['id'],
		cardId: string,
		shownCurrency?: string
	): Promise<Order> {
		// the customer of the order pays it (T-3089); checked first, so a login
		// that is not it learns nothing about the order or the tenant's payments
		await this._throwIfNotExists(orderId, ORDER_CUSTOMER_ONLY);
		assertCardPaymentsAvailable();

		const callId = uuid();

		this.log.info(
			{ callId, orderId, cardId },
			'.payWithStripe(orderId, cardId) called'
		);

		let order: Order;

		try {
			const _order = await this.get(orderId).pipe(first()).toPromise();

			if (_order != null) {
				order = _order;

				// A double tap or a retry must not charge the customer again,
				// and a cancelled order must not be charged at all.
				if (order.isPaid) {
					throw orderIsAlreadyPaidError();
				}

				if (order.isCancelled) {
					throw new Error('Order is cancelled and can not be paid');
				}

				const user = await this.usersService
					.get(order.user.id)
					.pipe(first())
					.toPromise();

				if (user != null) {
					const currency = this._stripeChargeCurrency(shownCurrency);

					// Stripe may have charged an earlier call whose answer was
					// lost (a timeout or a network drop), so the order stayed
					// unpaid. A retry with another card or currency, or after
					// the key expired, has another idempotency key, and Stripe
					// would charge the customer again: pay with that charge.
					const amount = toStripeAmountInCents(order.totalPrice);

					const earlierCharge = await this._findStripeChargeOfOrder(
						orderId,
						user.stripeCustomerId,
						amount,
						currency,
						callId
					);

					let charge: Stripe.Charge;
					let paidOrder: Order | null;

					try {
						if (earlierCharge != null) {
							this.log.warn(
								{
									callId,
									orderId,
									cardId,
									chargeId: earlierCharge.id,
								},
								'.payWithStripe(orderId, cardId) found an earlier charge of the order, paying with it instead of charging again'
							);

							charge = earlierCharge;
						} else {
							charge = await this.stripe.charges.create(
								{
									amount, // whole cents
									customer: user.stripeCustomerId,
									source: cardId,
									currency,
									description: 'Order id: ' + orderId,
									metadata: {
										orderId,
									},
								},
								{
									// Two concurrent calls for one order and card
									// create a single charge. The key holds the
									// currency, so a retry after the setting changed
									// is not refused as a reused key.
									idempotencyKey: stripeChargeIdempotencyKey(
										orderId,
										cardId,
										currency
									),
								}
							);
						}

						// Matches nothing when a cancel landed while Stripe was
						// charging: a cancelled order must not become paid.
						// Also matches nothing when a call with another card paid
						// the order first, so its charge id is never overwritten.
						// A call with the same card shares this charge (one
						// idempotency key), so it still matches.
						paidOrder = await this._updateIfMatches(
							orderId,
							{
								...notCancelledOrderFilter,
								$or: [
									{ isPaid: { $ne: true } },
									{ stripeChargeId: charge.id },
								],
							},
							{
								stripeChargeId: charge.id,
								isPaid: true,
							}
						);
					} catch (err) {
						// Stripe may have charged the card although the call
						// rejected (a connection reset or a timeout), or the
						// paid write failed after the charge. A cancel that
						// ran meanwhile found no charge yet to refund, and a
						// call with another card may have paid the order.
						await this._refundLostStripeChargesAfterFailure(
							orderId,
							user.stripeCustomerId,
							callId
						);

						throw err;
					}

					if (paidOrder == null) {
						const chargeId = charge.id;

						// When this read fails, the charge is still refunded below
						let latestOrder: Order | null = null;

						try {
							latestOrder = await this.getCurrent(orderId);
						} catch (err) {
							this.log.error(
								{ callId, orderId, chargeId, err },
								'.payWithStripe(orderId, cardId) could not read the order after the paid write matched nothing'
							);
						}

						// Another charge paid the order first, even when it was
						// cancelled since: that charge stays on the order, so
						// only this second charge is refunded here.
						if (
							latestOrder != null &&
							latestOrder.isPaid &&
							latestOrder.stripeChargeId !== chargeId
						) {
							this.log.warn(
								{
									callId,
									orderId,
									chargeId,
									paidChargeId: latestOrder.stripeChargeId,
								},
								'.payWithStripe(orderId, cardId) order was paid with another charge during the charge, refunding it'
							);

							try {
								await this.stripe.refunds.create(
									{ charge: chargeId },
									{
										idempotencyKey: `refund-order-${orderId}-charge-${chargeId}`,
									}
								);
							} catch (err) {
								this.log.error(
									{ callId, orderId, chargeId, err },
									'.payWithStripe(orderId, cardId) could not refund the second charge of a paid order'
								);
							}

							throw orderIsAlreadyPaidError();
						}

						// The read failed, so the order may be paid with another
						// charge, which the cancelled path below would replace.
						// Store this charge only on an unpaid order, then refund it.
						if (latestOrder == null) {
							try {
								await this._updateIfMatches(
									orderId,
									{ isPaid: { $ne: true } },
									{ stripeChargeId: chargeId }
								);
							} catch (err) {
								this.log.error(
									{ callId, orderId, chargeId, err },
									'.payWithStripe(orderId, cardId) could not store the charge of an order it could not read'
								);
							}

							try {
								await this.stripe.refunds.create(
									{ charge: chargeId },
									{
										idempotencyKey: `refund-order-${orderId}-charge-${chargeId}`,
									}
								);
							} catch (err) {
								this.log.error(
									{ callId, orderId, chargeId, err },
									'.payWithStripe(orderId, cardId) could not refund the charge of an order it could not read'
								);
							}

							throw new Error(
								`Order ${orderId} is cancelled or already paid`
							);
						}

						this.log.warn(
							{ callId, orderId, chargeId },
							'.payWithStripe(orderId, cardId) order was cancelled during the charge, refunding it'
						);

						// Keep the charge traceable, so refundWithStripe can
						// retry when the refund below fails.
						try {
							await this.update(orderId, {
								stripeChargeId: chargeId,
							});
						} catch (err) {
							this.log.error(
								{ callId, orderId, chargeId, err },
								'.payWithStripe(orderId, cardId) could not store the charge of a cancelled order'
							);
						}

						try {
							await this.stripe.refunds.create(
								{ charge: chargeId },
								{
									idempotencyKey: `refund-order-${orderId}-charge-${chargeId}`,
								}
							);
						} catch (err) {
							// refundWithStripe from the app may have refunded
							// this charge first: the money is back already.
							if (
								err != null &&
								err.code === 'charge_already_refunded'
							) {
								this.log.info(
									{ callId, orderId, chargeId, err },
									'.payWithStripe(orderId, cardId) the charge of a cancelled order was already refunded'
								);
							} else {
								this.log.error(
									{ callId, orderId, chargeId, err },
									'.payWithStripe(orderId, cardId) could not refund the charge of a cancelled order'
								);
							}
						}

						throw orderIsCancelledError(orderId);
					}

					order = paidOrder;
				} else {
					throw new Error('User specified in order is not found!');
				}
			} else {
				throw new Error("couldn't find order with such id");
			}
		} catch (err) {
			this.log.error(
				{ callId, orderId, cardId, err },
				'.payWithStripe(orderId, cardId) thrown error!'
			);
			throw err;
		}

		this.log.info(
			{ callId, orderId, cardId, order },
			'.payWithStripe(orderId, cardId) accepted payment'
		);

		return order;
	}

	/**
	 * Runs after the charge or the paid write of payWithStripe failed: Stripe
	 * may have charged the card anyway. A cancel that ran while Stripe was
	 * charging found no charge to refund, so the charges of an order that is
	 * now cancelled and unpaid are refunded here, with the key payWithStripe
	 * refunds them with, so none is refunded twice. On an order another
	 * charge paid meanwhile, also a cancelled one, every other charge is
	 * refunded. An unpaid order that is not cancelled is left alone: a retry
	 * pays with its charge, and a later cancel refunds it.
	 * Never rejects: errors are logged, so the caller rethrows its own error.
	 *
	 * @param {Order['id']} orderId
	 * @param {string} [customerId] Stripe customer the order was charged to
	 * @param {string} callId payWithStripe call, for the log
	 * @returns {Promise<void>}
	 */
	private async _refundLostStripeChargesAfterFailure(
		orderId: Order['id'],
		customerId: string | undefined,
		callId: string
	): Promise<void> {
		let latestOrder: Order | null;

		try {
			latestOrder = await this.getCurrent(orderId);
		} catch (err) {
			this.log.error(
				{ callId, orderId, err },
				'.payWithStripe(orderId, cardId) could not read the order after the charge or the paid write failed'
			);

			return;
		}

		if (latestOrder == null) {
			return;
		}

		// Another charge paid the order first, e.g. one of a call with
		// another card, even when it was cancelled since: that charge stays
		// on the order, and refundWithStripe refunds only it.
		if (latestOrder.isPaid) {
			await this._refundOtherStripeChargesOfPaidOrder(
				latestOrder,
				customerId,
				callId
			);

			return;
		}

		if (!latestOrder.isCancelled) {
			return;
		}

		this.log.warn(
			{ callId, orderId },
			'.payWithStripe(orderId, cardId) order was cancelled while the charge or the paid write failed, refunding its lost charges'
		);

		// Never rejects
		await this.refundLostStripeCharges(latestOrder);
	}

	/**
	 * Refunds the charges of a paid order other than the one it was paid
	 * with, e.g. one Stripe made for a call whose answer was lost while a
	 * call with another card paid the order. The order keeps its charge id.
	 * Never rejects: errors are logged.
	 *
	 * @param {Order} order the paid order as read after the failure
	 * @param {string} [customerId] Stripe customer the order was charged to
	 * @param {string} callId payWithStripe call, for the log
	 * @returns {Promise<void>}
	 */
	private async _refundOtherStripeChargesOfPaidOrder(
		order: Order,
		customerId: string | undefined,
		callId: string
	): Promise<void> {
		const orderId = order.id;
		const paidChargeId = order.stripeChargeId;

		let charges: Stripe.Charge[];

		try {
			charges = await this._unrefundedStripeChargesOfOrder(
				orderId,
				customerId
			);
		} catch (err) {
			this.log.error(
				{ callId, orderId, paidChargeId, err },
				'.payWithStripe(orderId, cardId) could not look for other charges of the paid order'
			);

			return;
		}

		for (const charge of charges) {
			const chargeId = charge.id;

			if (chargeId === paidChargeId) {
				continue;
			}

			this.log.warn(
				{ callId, orderId, chargeId, paidChargeId },
				'.payWithStripe(orderId, cardId) order was paid with another charge while the charge or the paid write failed, refunding it'
			);

			try {
				await this.stripe.refunds.create(
					{ charge: chargeId },
					{
						idempotencyKey: `refund-order-${orderId}-charge-${chargeId}`,
					}
				);
			} catch (err) {
				if (err != null && err.code === 'charge_already_refunded') {
					this.log.info(
						{ callId, orderId, chargeId, err },
						'.payWithStripe(orderId, cardId) the other charge of the paid order was already refunded'
					);
				} else {
					this.log.error(
						{ callId, orderId, chargeId, err },
						'.payWithStripe(orderId, cardId) could not refund the other charge of the paid order'
					);
				}
			}
		}
	}

	/**
	 * The newest charge of the customer that paid for the order and was not
	 * refunded, e.g. one Stripe made while its answer to payWithStripe was lost
	 *
	 * @param {Order['id']} orderId order the charge was made for, as in its
	 * `metadata.orderId`
	 * @param {string} [customerId] Stripe customer the order was charged to
	 * @param {string} callId payWithStripe call, for the log
	 * @returns {Promise<Stripe.Charge | null>} null when the newest 100
	 * charges of the customer hold none for the order
	 * @throws {Error} when Stripe can not list the charges, or when the only
	 * charges of the order were partly refunded or disputed: the caller then
	 * refuses the payment instead of charging a card that may be charged already
	 */
	private async _findStripeChargeOfOrder(
		orderId: Order['id'],
		customerId: string | undefined,
		amount: number,
		currency: string,
		callId: string
	): Promise<Stripe.Charge | null> {
		let chargesOfOrder: Stripe.Charge[];

		try {
			chargesOfOrder = await this._unrefundedStripeChargesOfOrder(
				orderId,
				customerId
			);
		} catch (err) {
			this.log.error(
				{ callId, orderId, err },
				'.payWithStripe(orderId, cardId) could not list the earlier charges of the customer'
			);

			throw new Error(
				`Could not check whether order ${orderId} was charged already, so it was not charged`
			);
		}

		// A partly refunded or disputed charge no longer holds the whole
		// payment, and a charge of another amount or currency is not the
		// payment of the order as it is now: neither marks the order paid.
		const charge = chargesOfOrder.find(
			(c) =>
				!(c.amount_refunded > 0) &&
				!c.disputed &&
				c.amount === amount &&
				c.currency === currency
		);

		if (charge != null) {
			return charge;
		}

		// Charging again could make the customer pay twice: refuse instead,
		// so the charge is checked by hand.
		if (chargesOfOrder.length > 0) {
			this.log.error(
				{
					callId,
					orderId,
					chargeIds: chargesOfOrder.map((c) => c.id),
				},
				'.payWithStripe(orderId, cardId) found an earlier charge of the order that was partly refunded, disputed, or of another amount or currency'
			);

			throw new Error(
				`Order ${orderId} has an earlier charge that was partly refunded or disputed, or is of another amount or currency, so it was not charged again`
			);
		}

		return null;
	}

	/**
	 * The succeeded charges of the customer for the order that are not fully
	 * refunded, newest first. A partly refunded or disputed charge, or one of
	 * another amount, is in the list too.
	 *
	 * @param {Order['id']} orderId order the charges were made for, as in
	 * their `metadata.orderId`
	 * @param {string} [customerId] Stripe customer the order was charged to
	 * @returns {Promise<Stripe.Charge[]>} empty, without a Stripe call, when
	 * there is no customer; else from the newest 100 charges of the customer
	 * @throws {Error} the Stripe error when it can not list the charges
	 */
	private async _unrefundedStripeChargesOfOrder(
		orderId: Order['id'],
		customerId: string | undefined
	): Promise<Stripe.Charge[]> {
		// Without a customer, the list would hold the charges of every
		// customer. A card is charged only through its customer, so there
		// is no charge of the order to find.
		if (customerId == null || customerId === '') {
			return [];
		}

		// Newest first: the page holds the charge of a lost answer
		// unless the customer was charged 100 times since.
		const charges = await this.stripe.charges.list({
			customer: customerId,
			limit: 100,
		});

		return charges.data.filter(
			(c) =>
				c.status === 'succeeded' &&
				!c.refunded &&
				c.metadata != null &&
				c.metadata.orderId === String(orderId)
		);
	}

	/**
	 * Currency to charge a card in. env.ts refuses a bad STRIPE_CURRENCY at
	 * boot; resolving it again also keeps a currency that is not split into
	 * 100 minor units away from the cents amount.
	 *
	 * @param {string} [shownCurrency] currency the customer was shown
	 * @returns {string} lower-case code, e.g. `usd`
	 * @throws {Error} named STRIPE_CURRENCY_CHANGED_ERROR when the customer
	 * was shown another currency, e.g. after a restart with a new setting
	 * while the shop page stayed open
	 */
	private _stripeChargeCurrency(shownCurrency?: string): string {
		const currency = resolveStripeCurrency(env.STRIPE_CURRENCY);

		if (
			shownCurrency != null &&
			String(shownCurrency).trim().toLowerCase() !== currency
		) {
			const error = new Error(
				`Charge currency is ${currency}, but the customer was shown ${shownCurrency}`
			);
			error.name = STRIPE_CURRENCY_CHANGED_ERROR;
			throw error;
		}

		return currency;
	}

	/**
	 * Refund money for cancelled order via Stripe.
	 * Refuses orders that are not cancelled, and orders that were delivered
	 * (carrier DeliveryCompleted or warehouse GivenToCustomer). Issue and
	 * refusal statuses stay refundable once the order is cancelled.
	 * A charge Stripe reports as already refunded resolves with the order,
	 * so a repeated cancel still completes; any other Stripe error rejects.
	 * TODO: move to Payments Service
	 *
	 * @param {Order['id']} orderId
	 * @returns {Promise<Order>}
	 * @memberof OrdersService
	 */
	@asyncListener()
	async refundWithStripe(orderId: Order['id']): Promise<Order> {
		// the customer of the order (the shops refund right after cancelling),
		// its store and admins (T-3089); the rules below stay
		await this._throwIfNotExists(orderId, ORDER_PARTIES);

		const callId = uuid();

		this.log.info({ callId, orderId }, '.refundWithStripe(orderId) called');

		let refund: Stripe.Refund;
		let order: Order | null;

		try {
			order = await this.get(orderId).pipe(first()).toPromise();

			if (order != null) {
				if (!order.isCancelled) {
					throw new Error(
						`Order ${orderId} is not cancelled, so it cannot be refunded`
					);
				}

				if (
					order.carrierStatus ===
						OrderCarrierStatus.DeliveryCompleted ||
					order.warehouseStatus ===
						OrderWarehouseStatus.GivenToCustomer
				) {
					throw new Error(
						`Order ${orderId} was delivered to the customer, so it cannot be refunded`
					);
				}

				if (order.stripeChargeId != null) {
					const chargeId = order.stripeChargeId;

					try {
						refund = await this.stripe.refunds.create({
							charge: chargeId,
						});
					} catch (err) {
						// A repeated cancel (double tap, a lost reply) or
						// payWithStripe refunded this charge before: the
						// customer has the money back, so the cancel is done.
						if (
							err != null &&
							err.code === 'charge_already_refunded'
						) {
							this.log.info(
								{ callId, orderId, chargeId, err },
								'.refundWithStripe(orderId) charge was already refunded'
							);
							return order;
						}

						throw err;
					}

					this.log.info(
						{ callId, orderId, refund },
						'.refundWithStripe(orderId) made refund'
					);
					return order;
				} else {
					throw new Error(
						`There is no order with stripeChargeId field and id of ${orderId} to refundWithStripe on!`
					);
				}
			} else {
				throw new Error(
					`There is no order with id of ${orderId} to refundWithStripe on!`
				);
			}
		} catch (err) {
			this.log.error(
				{ callId, orderId, err },
				'.refundWithStripe(orderId) thrown error!'
			);
			throw err;
		}
	}

	/**
	 * Refunds the charges Stripe made for a cancelled order that stayed
	 * unpaid, e.g. when the answer to payWithStripe was lost (a timeout or a
	 * network drop) or its paid write failed. The shop asks refundWithStripe
	 * to refund only a paid order, so the customer would else have paid for
	 * a cancelled order. Each charge is refunded with the key payWithStripe
	 * refunds it with, so the two never refund it twice, and its id is
	 * stored on the order.
	 * Never rejects: a Stripe or database error is logged, and the cancel
	 * stays done.
	 * Not a listener: only the server calls it, after a cancel it wrote.
	 *
	 * @param {Order} order the order as the cancel wrote it
	 * @returns {Promise<void>}
	 * @memberof OrdersService
	 */
	async refundLostStripeCharges(order: Order): Promise<void> {
		// refundWithStripe refunds a paid order. An order that is not
		// cancelled may still be paid with its earlier charge by a retry.
		if (order == null || !order.isCancelled || order.isPaid) {
			return;
		}

		const orderId = order.id;
		const callId = uuid();

		let charges: Stripe.Charge[];

		try {
			const user = await this.usersService
				.get(order.user.id)
				.pipe(first())
				.toPromise();

			// No Stripe call without a customer, e.g. for a cash order
			charges = await this._unrefundedStripeChargesOfOrder(
				orderId,
				user != null ? user.stripeCustomerId : undefined
			);
		} catch (err) {
			this.log.error(
				{ callId, orderId, err },
				'.refundLostStripeCharges(order) could not look for charges of the unpaid cancelled order'
			);
			return;
		}

		// The order holds one charge id: once a refund failed, that charge
		// stays on the order, so a later refunded charge does not hide it.
		let aRefundFailed = false;

		for (const charge of charges) {
			const refunded = await this._refundLostStripeCharge(
				orderId,
				charge.id,
				callId,
				!aRefundFailed
			);

			if (!refunded) {
				aRefundFailed = true;
			}
		}
	}

	/**
	 * Stores the charge on the unpaid cancelled order and refunds it.
	 * Never rejects: errors are logged.
	 *
	 * @param {boolean} storeChargeId false to keep the charge id the order
	 * holds, e.g. one whose refund failed
	 * @returns {Promise<boolean>} true when the charge is refunded, also by an
	 * earlier call
	 */
	private async _refundLostStripeCharge(
		orderId: Order['id'],
		chargeId: string,
		callId: string,
		storeChargeId: boolean
	): Promise<boolean> {
		// Keep the charge traceable, also when the refund below fails.
		// Only on an unpaid order, so the charge of a paid one stays.
		if (storeChargeId) {
			try {
				await this._updateIfMatches(
					orderId,
					{ isPaid: { $ne: true } },
					{ stripeChargeId: chargeId }
				);
			} catch (err) {
				this.log.error(
					{ callId, orderId, chargeId, err },
					'.refundLostStripeCharges(order) could not store the charge of the unpaid cancelled order'
				);
			}
		}

		try {
			const refund = await this.stripe.refunds.create(
				{ charge: chargeId },
				{
					idempotencyKey: `refund-order-${orderId}-charge-${chargeId}`,
				}
			);

			this.log.info(
				{ callId, orderId, chargeId, refundId: refund.id },
				'.refundLostStripeCharges(order) refunded a charge of the unpaid cancelled order'
			);

			return true;
		} catch (err) {
			// payWithStripe may have refunded this charge first
			if (err != null && err.code === 'charge_already_refunded') {
				this.log.info(
					{ callId, orderId, chargeId, err },
					'.refundLostStripeCharges(order) the charge of the unpaid cancelled order was already refunded'
				);

				return true;
			}

			this.log.error(
				{ callId, orderId, chargeId, err },
				'.refundLostStripeCharges(order) could not refund a charge of the unpaid cancelled order'
			);

			return false;
		}
	}

	/**
	 * Confirms the order: it becomes ReadyForProcessing for the store.
	 * Only an order the store has not started yet (NoStatus or already
	 * ReadyForProcessing) can be confirmed. This listener is public, so
	 * it must never move an order the store already works on, or handed over,
	 * back to ReadyForProcessing: such an order could be cancelled, restocked
	 * and refunded again.
	 *
	 * @returns the confirmed order, unchanged when it was confirmed already
	 * @throws when the order is cancelled or already past ReadyForProcessing,
	 * also when that happened after the first check
	 */
	@asyncListener()
	async confirm(orderId: Order['id']): Promise<Order> {
		// the customer of the order confirms it (T-3089)
		await this._throwIfNotExists(orderId, ORDER_CUSTOMER_ONLY);

		const currentOrder = await this._get(orderId);

		if (currentOrder.isCancelled) {
			throw orderIsCancelledError(orderId);
		}

		const currentStatus =
			currentOrder.warehouseStatus ?? OrderWarehouseStatus.NoStatus;

		if (
			currentOrder.isConfirmed &&
			currentStatus === OrderWarehouseStatus.ReadyForProcessing
		) {
			// The apps confirm again after the payment: nothing to write
			return currentOrder;
		}

		assertWarehouseStatusTransition(
			currentStatus,
			OrderWarehouseStatus.ReadyForProcessing
		);

		// Matches nothing when a cancel or a store status change landed after the checks above
		const order = await this._updateIfMatches(
			orderId,
			{
				...notCancelledOrderFilter,
				warehouseStatus: {
					$in: [
						OrderWarehouseStatus.NoStatus,
						OrderWarehouseStatus.ReadyForProcessing,
						null,
					],
				},
			},
			{
				isConfirmed: true,
				warehouseStatus: OrderWarehouseStatus.ReadyForProcessing,
			}
		);

		if (order == null) {
			const latestOrder = await this._get(orderId);

			if (latestOrder.isCancelled) {
				throw orderIsCancelledError(orderId);
			}

			assertWarehouseStatusTransition(
				latestOrder.warehouseStatus ?? OrderWarehouseStatus.NoStatus,
				OrderWarehouseStatus.ReadyForProcessing
			);

			throw new Error(`Order ${orderId} could not be confirmed!`);
		}

		return order;
	}

	@asyncListener()
	async addProducts(
		orderId: Order['id'],
		products,
		warehouseId: Warehouse['id']
	): Promise<Order> {
		await this._throwIfNotExists(orderId);

		assertValidOrderProductCounts(products);

		const order = await this._get(orderId);

		assertOrderProductsCanChange(order);
		assertOrderStore(order, warehouseId);

		const oldProductsIds = order.products.map(
			(p: OrderProduct) => p.product.id
		);

		const addedProducts = products.filter(
			(p: { [x: string]: string }) =>
				!oldProductsIds.includes(p['productId'])
		);

		// Build the new lines before any stock write: a product the store
		// does not sell throws here and leaves the stock untouched
		const warehouse = (await this.warehousesService
			.get(order.warehouseId, true)
			.pipe(first())
			.toPromise()) as WithFullProducts;

		const warehouseProducts = _.keyBy(warehouse.products, 'productId');

		const newOrderProducts = _.map(
			addedProducts,
			(args): IOrderProductCreateObject => {
				const wProduct = warehouseProducts[args.productId];

				if (!wProduct) {
					throw new Error(
						`WarehouseOrdersService got call to create(userId, orderProducts) - But there is no product with the id ${args.productId}!`
					);
				}

				return {
					count: args.count,
					price: wProduct.price,
					initialPrice: wProduct.initialPrice,
					deliveryTimeMin: wProduct.deliveryTimeMin,
					deliveryTimeMax: wProduct.deliveryTimeMax,
					product: wProduct.product as Product,

					isManufacturing: wProduct.isManufacturing,
					isCarrierRequired: wProduct.isCarrierRequired,
					isDeliveryRequired: wProduct.isDeliveryRequired,
					isTakeaway: wProduct.isTakeaway,
				};
			}
		);

		// The stock this call takes: more of the products the order already
		// holds, then the new lines. A product the order holds on two lines
		// (the shops' addMore appends one per buy) gets each requested count
		// on its first line only, so it is taken and charged once.
		const stockLines: OrderStockLine[] = [];

		for (const { productId, count } of products) {
			const orderProduct = order.products.find(
				(p: OrderProduct) => p.product.id === productId
			);

			if (orderProduct) {
				orderProduct.count += count;

				stockLines.push({ productId, count });
			}
		}

		for (const product of addedProducts) {
			stockLines.push({
				productId: product.productId,
				count: product.count,
			});
		}

		// No transactions (the database has no replica set): take the stock
		// of every line first, and save the order only once every line has
		// it. A refused line puts the lines already taken back, a failed
		// save puts all of them back. The sold counts go up last.
		await takeOrderStock(
			this.warehousesProductsService,
			this.log,
			order.warehouseId,
			stockLines
		);

		let updatedOrder: Order | null;

		try {
			// One conditional write of the lines read above: it matches only
			// an order whose products can still change and that nothing
			// wrote since the read (every write through Mongoose sets
			// _updatedAt). A cancel, a hand-over or another change of the
			// lines (a concurrent addMore) makes it match nothing, instead
			// of being overwritten.
			updatedOrder = await this._updateIfMatches(
				orderId,
				{
					...productsCanChangeOrderFilter,
					_updatedAt: order._updatedAt ?? null,
				},
				{ products: [...order.products, ...newOrderProducts] }
			);
		} catch (err) {
			await putOrderStockBack(
				this.warehousesProductsService,
				this.log,
				order.warehouseId,
				stockLines
			);
			throw err;
		}

		if (updatedOrder == null) {
			await putOrderStockBack(
				this.warehousesProductsService,
				this.log,
				order.warehouseId,
				stockLines
			);
			throw new Error(
				`Order ${orderId} was cancelled, handed over or changed while products were added, so they were not added!`
			);
		}

		// The order is saved: a sold count that cannot be raised is only
		// logged, so the call still returns the saved order.
		await increaseOrderSoldCounts(
			this.warehousesProductsService,
			this.log,
			order.warehouseId,
			stockLines
		);

		return updatedOrder;
	}

	@asyncListener()
	async decreaseOrderProducts(
		orderId: Order['id'],
		products: any, // TODO: specify correct Type
		warehouseId: Warehouse['id']
	): Promise<Order> {
		await this._throwIfNotExists(orderId);

		assertValidOrderProductCounts(products);

		const order = await this._get(orderId);

		assertOrderProductsCanChange(order);
		assertOrderStore(order, warehouseId);

		// Check every line before any stock write: a refused line must not
		// leave the earlier lines restocked while the order stays the same
		const decreases = new Map<
			string,
			{ orderProduct: OrderProduct; count: number }
		>();

		for (const { productId, count } of products) {
			const orderProduct = order.products.find(
				(p: OrderProduct) => p.product.id === productId
			);

			if (!orderProduct) {
				throw new Error(
					`Order ${orderId} has no product with the id ${productId}!`
				);
			}

			const decrease = decreases.has(productId)
				? decreases.get(productId).count + count
				: count;

			if (orderProduct.count - decrease < 1) {
				throw new Error(`You can not decrease product to be === 0 !`);
			}

			decreases.set(productId, { orderProduct, count: decrease });
		}

		for (const { orderProduct, count } of decreases.values()) {
			orderProduct.count -= count;
		}

		// One conditional write of the lines read above, as in addProducts: a
		// cancel, a hand-over or another change of the lines (a concurrent
		// addMore) since the read makes it match nothing, instead of being
		// overwritten. The stock goes back only once the order holds the
		// lower counts, so a refused call leaves the stock unchanged.
		const updatedOrder = await this._updateIfMatches(
			orderId,
			{
				...productsCanChangeOrderFilter,
				_updatedAt: order._updatedAt ?? null,
			},
			{ products: order.products }
		);

		if (updatedOrder == null) {
			throw new Error(
				`Order ${orderId} was cancelled, handed over or changed while product counts were lowered, so they were not lowered!`
			);
		}

		await this._restockSavedOrderLines(
			order.warehouseId,
			[...decreases].map(([productId, { count }]) => ({
				productId,
				count,
			}))
		);

		return updatedOrder;
	}

	@asyncListener()
	async removeProducts(
		orderId: Order['id'],
		productsIds: string[]
	): Promise<Order> {
		// the customer of the order, its store and admins (T-3089)
		await this._throwIfNotExists(orderId, ORDER_PARTIES);

		const order = await this._get(orderId);

		// A cancelled or handed over order must not put its products back into stock again
		assertOrderProductsCanChange(order);

		const newProducts = order.products.filter(
			(p: OrderProduct) => !productsIds.includes(p.product.id)
		);

		const removedProducts = order.products.filter((p: OrderProduct) =>
			productsIds.includes(p.product.id)
		);

		// One conditional write of the lines read above, as in addProducts: a
		// cancel (which restocks every line itself), a hand-over or another
		// change of the lines (a concurrent addMore) since the read makes it
		// match nothing, instead of being overwritten.
		const updatedOrder = await this._updateIfMatches(
			orderId,
			{
				...productsCanChangeOrderFilter,
				_updatedAt: order._updatedAt ?? null,
			},
			{ products: newProducts }
		);

		if (updatedOrder == null) {
			throw new Error(
				`Order ${orderId} was cancelled, handed over or changed while products were removed, so they were not removed!`
			);
		}

		// The removed lines go back into stock (and their sold counts down)
		// only once the order no longer holds them, so a refused call leaves
		// the stock unchanged
		await this._restockSavedOrderLines(
			order.warehouseId,
			removedProducts.map((orderProduct: OrderProduct) => ({
				productId: orderProduct.product.id,
				count: orderProduct.count,
			}))
		);

		return updatedOrder;
	}

	@asyncListener()
	async addProductComment(
		orderId: Order['id'],
		productId: string,
		comment: string
	): Promise<Order> {
		// the customer of the order, its store and admins (T-3089)
		await this._throwIfNotExists(orderId, ORDER_PARTIES);

		const order = await this._get(orderId);
		// Throws a clear error for an unknown line or a bad comment, instead of
		// a TypeError on `undefined`
		findOrderProductForComment(order, productId, comment);

		// Writes only the comment of that line (a positional update), never
		// the lines read above: a line a concurrent addMore or comment wrote
		// meanwhile stays. It matches nothing when the line was removed since.
		const updatedOrder = await this._updateIfMatches(
			orderId,
			{ 'products._id': productId },
			{ $set: { 'products.$.comment': comment } }
		);

		if (updatedOrder == null) {
			throw new Error(
				`Order ${orderId} has no product line with the id ${productId}!`
			);
		}

		return this.get(orderId, {
			populateWarehouse: true,
			populateCarrier: true,
		})
			.pipe(first())
			.toPromise();
	}

	/**
	 * Cancels the order with one conditional write that matches only an order
	 * that is not cancelled and not given to the customer yet.
	 *
	 * @returns the cancelled order, or null when another cancel got there
	 * first (nothing written, so the caller must not restock again)
	 * @throws when the order was given to the customer, also when that
	 * happened after the first check
	 */
	@asyncListener()
	async cancel(orderId: Order['id']): Promise<Order | null> {
		// the customer of the order, its store and admins (T-3089)
		await this._throwIfNotExists(orderId, ORDER_PARTIES);

		// A delivered order must stay delivered: this listener is public too
		assertOrderCanBeCancelled(await this._get(orderId));

		const cancelled = await this._updateIfMatches(
			orderId,
			cancellableOrderFilter,
			{
				isCancelled: true,
				finishedProcessingTime: Date.now(),
			}
		);

		if (cancelled == null) {
			// Delivered after the check above, or cancelled by another call
			assertOrderCanBeCancelled(await this._get(orderId));
		}

		return cancelled;
	}

	/**
	 * Set order with given Id as Paid
	 *
	 * @param {Order['id']} orderId
	 * @returns {Promise<Order>}
	 * @memberof OrdersService
	 */
	@asyncListener()
	async paid(orderId: Order['id']): Promise<Order> {
		await this._throwIfNotExists(orderId);

		const currentOrder = await this._get(orderId);

		assertOwnStoreOrder(currentOrder);

		if (currentOrder.isCancelled) {
			throw orderIsCancelledError(orderId);
		}

		// Matches nothing when a cancel landed after the check above
		const order = await this._updateIfMatches(
			orderId,
			notCancelledOrderFilter,
			{ isPaid: true }
		);

		if (order == null) {
			throw orderIsCancelledError(orderId);
		}

		return order;
	}

	@asyncListener()
	async getStoreOrdersChartTotalOrders(storeId: string): Promise<any> {
		// a store login reads its own store only (T-3096)
		assertOwnStore(storeId);

		const ordersRaw = await this.Model.find({
			warehouse: storeId,
			isDeleted: { $eq: false },
		})
			.select({
				isCancelled: 1,
				isPaid: 1,
				carrier: 1,
				carrierStatus: 1,
				warehouseStatus: 1,
				_createdAt: 1,
				'products.price': 1,
				'products.count': 1,
			})
			.lean()
			.exec();

		const orders = _.map(ordersRaw, (o) => {
			return {
				totalPrice: this._getOrderTotalPrice(o),
				isCompleted: this._isOrderCompleted(o),
				isCancelled: o.isCancelled,
				_createdAt: o._createdAt,
			};
		});

		return orders.filter((o) => o.isCompleted);
	}

	@asyncListener()
	async getOrdersChartTotalOrders(): Promise<any> {
		const ordersRaw = await this.Model.find({
			isDeleted: { $eq: false },
		})
			.select({
				isCancelled: 1,
				isPaid: 1,
				carrier: 1,
				carrierStatus: 1,
				warehouseStatus: 1,
				_createdAt: 1,
				'products.price': 1,
				'products.count': 1,
			})
			.lean()
			.exec();

		const orders = _.map(ordersRaw, (o) => {
			return {
				totalPrice: this._getOrderTotalPrice(o),
				isCompleted: this._isOrderCompleted(o),
				isCancelled: o.isCancelled,
				_createdAt: o._createdAt,
			};
		});

		const ordersRes = orders.filter((o) => o.isCompleted);

		return ordersRes;
	}

	@asyncListener()
	async getDashboardCompletedOrdersToday(): Promise<any> {
		const start = new Date();
		const end = new Date();

		start.setHours(0, 0, 0, 0);
		end.setHours(23, 59, 59, 999);

		const ordersRaw = await this.Model.find({
			isDeleted: { $eq: false },
			isCancelled: { $eq: false },
			_createdAt: { $gte: start, $lt: end },
		})
			.select({
				isCancelled: 1,
				isPaid: 1,
				carrier: 1,
				carrierStatus: 1,
				warehouseStatus: 1,
				_createdAt: 1,
				warehouse: 1,
				user: 1,
				'products.price': 1,
				'products.count': 1,
			})
			.lean()
			.exec();

		const orders = _.map(ordersRaw, (o) => {
			return {
				totalPrice: this._getOrderTotalPrice(o),
				isCompleted: this._isOrderCompleted(o),
				isCancelled: o.isCancelled,
				user: o.user,
				warehouseId: o.warehouse,
				_createdAt: o._createdAt,
			};
		});

		return orders.filter((o) => o.isCompleted);
	}

	@asyncListener()
	async getOrderedUsersInfo(storeId: string): Promise<any> {
		// a store login reads its own store only (T-3096)
		assertOwnStore(storeId);

		const orders = await this.Model.find({
			isDeleted: { $eq: false },
			warehouse: { $eq: storeId },
		})
			.select({
				user: 1,
				isPaid: 1,
				'products.price': 1,
				'products.count': 1,
			})
			.lean()
			.exec();

		const unique = (value, index, self) => {
			return (
				self
					.map((s) => s.user._id.toString())
					.indexOf(value.user._id.toString()) === index
			);
		};

		const oUsers = orders.filter(unique).map((o) => {
			const user: User = new User(o.user);
			return user;
		});

		const oUserIds = oUsers.map((u) => u.id);
		const realUsers = await this.usersService.find({
			isDeleted: false,
			_id: { $in: oUserIds },
		});

		return oUsers.map((u) => {
			const userOrders = orders.filter(
				(o) => o.user._id.toString() === u._id.toString()
			);

			let totalPrice = 0;

			const paidOrders = userOrders.filter((o: Order) => o.isPaid);

			if (paidOrders.length > 0) {
				totalPrice = paidOrders
					.map((o: Order) => this._getOrderTotalPrice(o))
					.reduce((a, b) => a + b);
			}

			return {
				user: realUsers.find((ru) => ru.id === u.id),
				ordersCount: userOrders.length,
				totalPrice,
			};
		});
	}

	@asyncListener()
	async getDashboardCompletedOrders(storeId?: string): Promise<any> {
		const quaryObj = {
			isDeleted: { $eq: false },
			isCancelled: { $eq: false },
		};

		if (storeId) {
			quaryObj['warehouse'] = { $eq: storeId };
		}

		const ordersRaw = await this.Model.find(quaryObj)
			.select({
				isCancelled: 1,
				isPaid: 1,
				carrier: 1,
				// user: 1,
				carrierStatus: 1,
				warehouseStatus: 1,
				// _createdAt: 1,
				warehouse: 1,
				'products.price': 1,
				'products.count': 1,
			})
			.lean()
			.exec();

		const orders = _.map(ordersRaw, (o) => {
			return {
				totalPrice: this._getOrderTotalPrice(o),
				warehouseId: o.warehouse,
				isCompleted: this._isOrderCompleted(o),
				// isCancelled: o.isCancelled,
				// user: o.user,
				// _createdAt: o._createdAt
			};
		});

		return orders.filter((o) => o.isCompleted);
	}

	@asyncListener()
	async getOrdersInDelivery(storeId: string): Promise<Order[]> {
		// a store login reads its own store only (T-3096)
		assertOwnStore(storeId);

		const orders = await this.Model.find({
			isDeleted: false,
			isCancelled: false,
			warehouse: storeId,
			carrierStatus: {
				$in: [
					OrderCarrierStatus.CarrierPickedUpOrder,
					OrderCarrierStatus.CarrierStartDelivery,
					OrderCarrierStatus.CarrierArrivedToCustomer,
				],
			},
		})
			.populate('carrier user')
			.lean()
			.exec();

		// lean documents have no `id` (the GraphQL `Order.id` is not nullable):
		// `new Order()` derives it from `_id`, like the other order queries
		return orders.map((o) => new Order(o as any));
	}

	private _getOrderTotalPrice(order: Order): number {
		return _.sum(_.map(order.products, (p) => p.count * p.price));
	}

	private _isOrderCompleted(order: Order): boolean {
		function getStatus(o: Order): OrderStatus {
			if (
				o.carrier == null ||
				o.carrierStatus <= OrderCarrierStatus.CarrierPickedUpOrder
			) {
				if (o.warehouseStatus >= 200) {
					return OrderStatus.WarehouseIssue;
				} else if (o.isCancelled) {
					return OrderStatus.CanceledWhileWarehousePreparation;
				} else {
					return OrderStatus.WarehousePreparation;
				}
			} else {
				if (o.carrierStatus >= 200) {
					return OrderStatus.CarrierIssue;
				} else if (o.isCancelled) {
					return OrderStatus.CanceledWhileInDelivery;
				} else if (
					o.isPaid &&
					o.carrierStatus === OrderCarrierStatus.DeliveryCompleted
				) {
					return OrderStatus.Delivered;
				} else {
					return OrderStatus.InDelivery;
				}
			}
		}
		return (
			(order.isPaid && getStatus(order) === OrderStatus.Delivered) ||
			order.isCancelled
		);
	}

	private async _get(
		id: string,
		options: { populateWarehouse?: boolean; populateCarrier?: boolean } = {}
	): Promise<Order> {
		const query = this.Model.findById(id);
		if (options.populateCarrier) {
			query.populate('carrier');
		}
		if (options.populateWarehouse) {
			query.populate('warehouse');
		}
		return new Order(
			(
				await query
					.sort({ _createdAt: -1, orderNumber: -1 })
					.lean()
					.exec()
			) as IOrder
		);
	}

	/**
	 * Writes `updateObj` only while the order still matches `conditions`, in
	 * one atomic findOneAndUpdate, and emits the same update event as `update`.
	 *
	 * @returns the updated order, or null when the order did not match
	 * (nothing written)
	 */
	private async _updateIfMatches(
		orderId: Order['id'],
		conditions: object,
		updateObj: any
	): Promise<Order | null> {
		const lastValue = await this.getCurrent(orderId);

		const raw = (await this.Model.findOneAndUpdate(
			{ _id: orderId, ...conditions },
			updateObj,
			{ new: true }
		)
			.lean()
			.exec()) as IOrder | null;

		if (raw == null) {
			return null;
		}

		const order = new Order(raw);

		this.existence.next({
			id: orderId,
			value: order,
			lastValue,
			type: ExistenceEventType.Updated,
		});

		return order;
	}

	/**
	 * Puts the lines an order edit took out of the saved order back into
	 * stock, then lowers their sold counts. The order is saved by then, so
	 * this never throws: a throw would report a saved edit as failed, and a
	 * retry of decreaseOrderProducts would lower the counts again. A line
	 * whose stock or sold count cannot be written is logged, and the other
	 * lines are still written. The stock goes first, as in cancel: a sold
	 * count is only a statistic and can be lower than the line (its raise
	 * is only logged when it fails), and it must not keep the stock out.
	 */
	private async _restockSavedOrderLines(
		warehouseId: string,
		lines: OrderStockLine[]
	): Promise<void> {
		await putOrderStockBack(
			this.warehousesProductsService,
			this.log,
			warehouseId,
			lines
		);

		const results = await Promise.allSettled(
			lines.map(async ({ productId, count }) =>
				this.warehousesProductsService.decreaseSoldCount(
					warehouseId,
					productId,
					count
				)
			)
		);

		results.forEach((result, i) => {
			if (result.status === 'rejected') {
				const { productId, count } = lines[i];

				this.log.error(
					{ warehouseId, productId, count, err: result.reason },
					'Order could not lower the sold count of a product'
				);
			}
		});
	}

	/**
	 * Throws when the order is not there. With `parties`, a customer, store or
	 * carrier login must also be one of them for THAT order (an admin, and the
	 * server's own calls, may act on any), and is refused on an order that is
	 * not there with the same error as on the order of somebody else, so the
	 * call is no check whether an order id exists (T-3089).
	 */
	private async _throwIfNotExists(
		orderId: string,
		parties?: OrderParties
	): Promise<void> {
		const order = await super.get(orderId).pipe(first()).toPromise();
		const exists = !!order && !order.isDeleted;

		if (parties) {
			assertOrderAccess(exists ? order : null, parties);
		}

		if (!exists) {
			throw Error(`Order with id '${orderId}' does not exists!`);
		}
	}
}
