import {
	Component,
	ViewChild,
	OnInit,
	OnDestroy,
	EventEmitter,
	Input,
	OnChanges,
	ChangeDetectionStrategy,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { ToasterService } from '@app/@core/toaster';
import { WizardComponent } from '@app/@shared/wizard';
import { LocalDataSource } from '@app/@shared/smart-table';
import { firstValueFrom, Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { TranslateService } from '@ngx-translate/core';
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap';
import WarehouseProduct from '@modules/server.common/entities/WarehouseProduct';
import { WarehouseProductsRouter } from '@modules/client.common.angular2/routers/warehouse-products-router.service';
import Warehouse from '@modules/server.common/entities/Warehouse';
import { ILocaleMember } from '@modules/server.common/interfaces/ILocale';
import { ProductLocalesService } from '@modules/client.common.angular2/locale/product-locales.service';
import { WarehousesService } from '@app/@core/data/warehouses.service';

const SHOW_TOP_PRODUCTS_QUANTITY: number = 10;

@Component({
	standalone: false,
	selector: 'ea-warehouse-products-view',
	styleUrls: ['./warehouse-products-view.component.scss'],
	changeDetection: ChangeDetectionStrategy.Eager,
	templateUrl: './warehouse-products-view.component.html',
})
export class WarehouseProductsViewComponent
	implements OnInit, OnDestroy, OnChanges
{
	private _ngDestroy$ = new Subject<void>();

	public warehouseID: string;
	public topWarehouseProducts: WarehouseProduct[];

	public productTitle: string;

	@Input()
	public warehouse: Warehouse;

	constructor(
		private warehouseProductsRouter: WarehouseProductsRouter,
		private _productLocalesService: ProductLocalesService,
		private readonly _router: Router,
		private toasterService: ToasterService,
		private readonly _warehousesService: WarehousesService,
	) {}

	ngOnChanges() {
		this._getTopWarehouseProducts();
	}
	ngOnInit() {
		this._getTopWarehouseProducts();
	}

	async removeProduct(warehouseProduct: WarehouseProduct) {
		// One server write that takes out only this product: saving the store
		// copy would write back the stock and sold counts it read, undoing
		// orders placed since.
		try {
			await firstValueFrom(
				this._warehousesService.removeProductsById(this.warehouse.id, [
					warehouseProduct.productId,
				]),
			);
		} catch (error) {
			this.toasterService.pop(
				'error',
				`Can't remove the product: ${error.message}`,
			);
		}
	}

	editProduct(warehouseProduct: WarehouseProduct) {
		this._router.navigate([
			'/products/list/' + warehouseProduct.product['id'] + '/edit',
		]);
	}

	protected addProduct(warehouseProduct: WarehouseProduct) {
		this.warehouseProductsRouter.increaseCount(
			this.warehouse.id,
			warehouseProduct.productId,
			1,
		);
		this.productTitle = this.localeTranslate(
			warehouseProduct.product['title'],
		);

		this.toasterService.pop(
			'info',
			`${this.productTitle} product amound increased!`,
		);
	}

	protected localeTranslate(member: ILocaleMember[]) {
		return this._productLocalesService.getTranslate(member);
	}

	private _getTopWarehouseProducts() {
		const id = this.warehouse.id;
		const quantity = SHOW_TOP_PRODUCTS_QUANTITY;
		this.warehouseID = id;

		this.warehouseProductsRouter
			.getTopProducts(this.warehouseID, quantity)
			.pipe(takeUntil(this._ngDestroy$))
			.subscribe((products) => (this.topWarehouseProducts = products));
	}

	ngOnDestroy() {
		this._ngDestroy$.next();
		this._ngDestroy$.complete();
	}
}
