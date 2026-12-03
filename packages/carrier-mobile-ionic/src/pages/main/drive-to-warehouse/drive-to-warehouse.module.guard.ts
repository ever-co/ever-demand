import { Injectable } from '@angular/core';
import { CanLoad, Route, Router } from '@angular/router';
import { Store } from '../../../services/store.service';
import { OrderRouter } from '@modules/client.common.angular2/routers/order-router.service';
import { first } from 'rxjs/operators';
import OrderCarrierStatus from '@modules/server.common/enums/OrderCarrierStatus';
import { isOrderNoLongerOpen } from '../../../services/order-no-longer-open';

@Injectable()
export class DriveToWarehouseModuleGuard implements CanLoad {
	constructor(
		private readonly store: Store,
		private readonly router: Router,
		private readonly orderRouter: OrderRouter,
	) {}

	async canLoad(route: Route) {
		const orderId = await this.store.orderId;
		if (orderId) {
			let order;

			try {
				order = await this.orderRouter
					.get(orderId, {
						populateCarrier: false,
						populateWarehouse: false,
					})
					.pipe(first())
					.toPromise();
			} catch (err) {
				if (!isOrderNoLongerOpen(err)) {
					throw err;
				}

				// another carrier took the order, or it is no longer offered
				// (T-3089): back to the work list
				this.store.orderId = null;
				this.router.navigateByUrl('/main/home');
				return false;
			}

			const driveToWarehouseFrom = await this.store.driveToWarehouseFrom;

			if (driveToWarehouseFrom === 'delivery') {
				return true;
			}

			if (order.carrierStatus > OrderCarrierStatus.CarrierSelectedOrder) {
				this.router.navigateByUrl('/main/starting-delivery');
				return false;
			}
		} else {
			this.router.navigateByUrl('/main/home');
			return false;
		}
		return true;
	}
}
