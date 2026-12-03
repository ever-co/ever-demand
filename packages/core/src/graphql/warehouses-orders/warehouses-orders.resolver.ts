import { Mutation, Resolver, Query } from '@nestjs/graphql';
import {
	WarehousesOrdersService,
	getStoreOrdersFingObj,
} from '../../services/warehouses';
import Order from '@modules/server.common/entities/Order';
import { IOrderCreateInput } from '@modules/server.common/routers/IWarehouseOrdersRouter';
import { first, map } from 'rxjs/operators';
import { OrdersService } from '../../services/orders';
import OrderStatus from '@modules/server.common/enums/OrderStatus';
import OrderWarehouseStatus from '@modules/server.common/enums/OrderWarehouseStatus';
import OrderCarrierStatus from '@modules/server.common/enums/OrderCarrierStatus';
import { ObjectId } from 'mongodb';
import { isObjectIdHexString } from '../../helpers/objectIds';
import { assertOwnStore } from '../../helpers/storeCustomer';

export type OrdersFilterModes =
	| 'ready'
	| 'in_delivery'
	| 'not_confirmed'
	| 'cancelled'
	| 'all';

@Resolver('WarehouseOrders')
export class WarehouseOrdersResolver {
	constructor(
		private readonly _warehousesOrdersService: WarehousesOrdersService,
		private readonly _ordersService: OrdersService
	) {}

	@Query()
	async getStoreOrders(_, { storeId }: { storeId: string }) {
		return this._warehousesOrdersService
			.get(storeId)
			.pipe(first())
			.toPromise();
	}

	@Query()
	async getDashboardOrdersChartOrders(_, { storeId }: { storeId: string }) {
		const resOrders = this._ordersService.getStoreOrdersChartTotalOrders(
			storeId
		);

		return resOrders;
	}

	@Query()
	async getNextOrderNumber(_, { storeId }: { storeId: string }) {
		// a store login reads its own store only (T-3096)
		assertOwnStore(storeId);

		return this._warehousesOrdersService.getNextOrderNumber(storeId);
	}
	@Query()
	async getMerchantsOrders() {
		return this._ordersService.Model.aggregate([
			{ $match: { warehouse: { $ne: null } } },
			{
				$group: {
					_id: '$warehouse',
					ordersCount: { $sum: 1 },
				},
			},
		]);
	}

	@Query()
	async getStoreOrdersTableData(_, { storeId, pagingOptions = {}, status }) {
		if (!pagingOptions || (pagingOptions && !pagingOptions['sort'])) {
			pagingOptions['sort'] = { field: '_createdAt', sortBy: 'asc' };
		}

		const orders = await this._warehousesOrdersService.getStoreOrders(
			storeId,
			pagingOptions,
			status
		);

		let page = 1;

		if (pagingOptions) {
			page = Math.ceil(
				pagingOptions['skip'] / pagingOptions['limit'] + 1
			);
		}

		return { orders: orders.map((o) => new Order(o)), page };
	}

	@Query()
	async getCountOfStoreOrders(
		_,
		{ storeId, status }: { storeId: string; status: OrdersFilterModes }
	) {
		// a store login counts its own store's orders only (T-3096)
		assertOwnStore(storeId);

		const findObj = getStoreOrdersFingObj(storeId, status);

		return this._ordersService.Model.find(findObj).countDocuments().exec();
	}

	@Query()
	async removeUserOrders(
		_,
		{ storeId, userId }: { storeId: string; userId: string }
	) {
		// `new ObjectId()` would fail with a BSON error (T-3045)
		if (!isObjectIdHexString(userId)) {
			throw new Error(
				`Invalid user id '${userId}': expected a 24-character hex ObjectId string`,
			);
		}

		const res = await this._ordersService.Model.updateMany(
			{
				'user._id': new ObjectId(userId),
				warehouse: storeId,
				isDeleted: false,
			},
			{ isDeleted: true }
		).exec();

		return {
			number: res.matchedCount,
			modified: res.modifiedCount,
		};
	}

	@Query()
	async getOrdersInDelivery(_, { storeId }: { storeId: string }) {
		const order = await this._ordersService.getOrdersInDelivery(storeId);
		return order || [];
	}

	@Mutation()
	async createOrder(
		_,
		{ createInput }: { createInput: IOrderCreateInput }
	): Promise<Order> {
		return this._warehousesOrdersService.create(createInput);
	}
}
