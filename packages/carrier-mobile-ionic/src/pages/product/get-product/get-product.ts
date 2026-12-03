import { Component, OnDestroy, ChangeDetectionStrategy } from '@angular/core';
import ICarrier from '@modules/server.common/interfaces/ICarrier';
import IOrder from '@modules/server.common/interfaces/IOrder';
import { OrderRouter } from '@modules/client.common.angular2/routers/order-router.service';
import { CarrierRouter } from '@modules/client.common.angular2/routers/carrier-router.service';
import OrderCarrierStatus from '@modules/server.common/enums/OrderCarrierStatus';
import { CarrierOrdersRouter } from '@modules/client.common.angular2/routers/carrier-orders-router.service';
import { ILocaleMember } from '@modules/server.common/interfaces/ILocale';
import { ProductLocalesService } from '@modules/client.common.angular2/locale/product-locales.service';
import { Store } from '../../../services/store.service';
import { first, takeUntil } from 'rxjs/operators';
import { firstValueFrom, Subject } from 'rxjs';
import { NavController } from '@ionic/angular/nav-controller';
import { environment } from '../../../environments/environment';
import { TranslateService } from '@ngx-translate/core';
import { isOrderNoLongerOpen } from '../../../services/order-no-longer-open';

@Component({
	standalone: false,
	selector: 'page-get-product',
	templateUrl: 'get-product.html',
	changeDetection: ChangeDetectionStrategy.Eager,
	styleUrls: ['./get-product.scss'],
})
export class GetProductPage implements OnDestroy {
	carrier: ICarrier;
	selectedOrder: IOrder;
	disabledButtons: boolean = true;
	private productsLocale: string;
	selectedProductImages: any;
	selectedProductTitles: any;
	orderCarrierCompetition: boolean;
	isTakenFromAnotherCarrier: boolean = false;

	private destroy$ = new Subject<void>();
	constructor(
		private orderRouter: OrderRouter,
		private carrierRouter: CarrierRouter,
		private carrierOrdersRouter: CarrierOrdersRouter,
		private _translateProductLocales: ProductLocalesService,
		private store: Store,
		private navCtrl: NavController,
		private translate: TranslateService,
	) {
		this.productsLocale =
			this.store.language || environment.DEFAULT_LANGUAGE;
	}

	ionViewWillEnter() {
		this.loadData();
	}

	async gotProduct() {
		this.disabledButtons = true;
		if (this.carrier && this.selectedOrder) {
			await this.carrierOrdersRouter.updateStatus(
				this.carrier['id'],
				OrderCarrierStatus.CarrierPickedUpOrder,
			);

			this.navCtrl.navigateRoot('/main/starting-delivery');
		} else {
			// TODO: replace with popup
			alert(await firstValueFrom(this.translate.get('COMMON.TRY_AGAIN')));
		}
		this.disabledButtons = false;
	}
	async gotProductWithCarrierCompetition() {
		this.disabledButtons = true;
		if (this.carrier && this.selectedOrder) {
			await this.carrierOrdersRouter.selectedForDelivery(
				this.carrier['id'],
				[this.selectedOrder['id']],
				this.orderCarrierCompetition,
			);

			this.navCtrl.navigateRoot('/main/starting-delivery');
		} else {
			// TODO: replace with popup
			alert(await firstValueFrom(this.translate.get('COMMON.TRY_AGAIN')));
		}
		this.disabledButtons = false;
	}

	async cancelWork() {
		this.disabledButtons = true;
		if (this.carrier && this.selectedOrder) {
			await this.carrierOrdersRouter.cancelDelivery(this.carrier['id'], [
				this.selectedOrder['id'],
			]);

			this.unselectOrder();
		} else {
			// 	// TODO: replace with popup
			alert(await firstValueFrom(this.translate.get('COMMON.TRY_AGAIN')));
		}
		this.disabledButtons = false;
	}

	localeTranslate(member: ILocaleMember[]): string {
		return this._translateProductLocales.getTranslate(member);
	}

	private async loadData() {
		this.carrier = await this.carrierRouter
			.get(this.store.carrierId)
			.pipe(first())
			.toPromise();
		await this.orderRouter
			.get(this.store.orderId, {
				populateWarehouse: true,
			})
			.pipe(takeUntil(this.destroy$))
			.subscribe({
				// the server ends (or refuses) the stream once the order is no
				// longer this carrier's (another carrier picked it up first,
				// T-3089): its only button goes back to the work list. (Leaving
				// the page completes it too, which changes nothing then.)
				error: (err) => {
					if (isOrderNoLongerOpen(err)) {
						this.isTakenFromAnotherCarrier = true;
					}
				},
				complete: () => (this.isTakenFromAnotherCarrier = true),
				next: (o) => {
					this.orderCarrierCompetition =
						o.warehouse['carrierCompetition'];

					this.isTakenFromAnotherCarrier =
						!!o.carrierId &&
						o.carrierId !== this.carrier._id &&
						o.carrierStatus >
							(this.orderCarrierCompetition
								? OrderCarrierStatus.CarrierSelectedOrder
								: OrderCarrierStatus.NoCarrier);

					this.selectedOrder = o;
					this.store.selectedOrder = o;
					this.disabledButtons = false;
					const imageUrls = [];
					const titles = [];
					this.selectedOrder.products.forEach((x) => {
						x.product.images.forEach((x) => {
							if (x.locale.match(this.productsLocale)) {
								imageUrls.push(x.url);
							}
						});
					});
					this.selectedOrder.products.forEach((x) => {
						x.product.title.forEach((x) => {
							if (x.locale.match(this.productsLocale)) {
								titles.push(x.value);
							}
						});
					});

					this.selectedProductImages = imageUrls;
					this.selectedProductTitles = titles;
				},
			});
	}

	unselectOrder() {
		this.store.selectedOrder = null;
		localStorage.removeItem('orderId');

		this.navCtrl.navigateRoot('/main/home');
	}

	ngOnDestroy(): void {
		this.destroy$.next();
		this.destroy$.complete();
	}
}
