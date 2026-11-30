import {
	OnDestroy,
	Component,
	Output,
	EventEmitter,
	Input,
	ViewChild,
	ChangeDetectionStrategy,
} from '@angular/core';
import { firstValueFrom, Subject, Subscription } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import WarehouseProduct from '@modules/server.common/entities/WarehouseProduct';
import { WarehouseProductsRouter } from '@modules/client.common.angular2/routers/warehouse-products-router.service';
import { ProductLocalesService } from '@modules/client.common.angular2/locale/product-locales.service';
import { ILocaleMember } from '@modules/server.common/interfaces/ILocale';
import Warehouse from '@modules/server.common/entities/Warehouse';
import { Router } from '@angular/router';
import { NotifyService } from '../../../../@core/services/notify/notify.service';
import { ConfirmationModalComponent } from '../../../../@shared/confirmation-modal/confirmation-modal.component';
import { NgbModal } from '@ng-bootstrap/ng-bootstrap';
import {
	WarehouseProductViewModel,
	WarehouseProductsComponent,
} from '@app/@shared/warehouse-product/forms/warehouse-products-table';
import { WarehousesService } from '@app/@core/data/warehouses.service';

@Component({
	standalone: false,
	selector: 'ea-store-products-table',
	templateUrl: './products-table.component.html',
	changeDetection: ChangeDetectionStrategy.Eager,
	styleUrls: ['./products-table.component.scss'],
})
export class ProductsTableComponent implements OnDestroy {
	@ViewChild('productsTable', { static: true })
	productsTable: WarehouseProductsComponent;

	@Output()
	addProducts: EventEmitter<boolean> = new EventEmitter();

	@Input()
	warehouse: Warehouse;

	loading: boolean;

	private ngDestroy$ = new Subject<void>();
	private warehouseProducts$: Subscription;

	constructor(
		private readonly _warehouseProductsRouter: WarehouseProductsRouter,
		private readonly _productLocalesService: ProductLocalesService,
		private readonly _router: Router,
		private readonly _notifyService: NotifyService,
		private readonly modalService: NgbModal,
		private readonly _warehousesService: WarehousesService,
	) {}

	editProduct(ev) {
		this._router.navigate(['/products/list/' + ev.data.id + '/edit']);
	}

	removeProduct(ev) {
		const activeModal = this.modalService.open(ConfirmationModalComponent, {
			size: 'sm',
			container: 'nb-layout',
			backdrop: 'static',
		});
		const modalComponent: ConfirmationModalComponent =
			activeModal.componentInstance;

		modalComponent.confirmEvent
			.pipe(takeUntil(modalComponent.ngDestroy$))
			.subscribe((dataEvent) => {
				// removeProducts shows its own errors: it never rejects
				void this.removeProducts([ev.data]);
				modalComponent.cancel();
			});
	}

	deleteSelectedRows() {
		void this.removeProducts(this.productsTable.selectedProducts);
	}

	localeTranslate(member: ILocaleMember[]) {
		return this._productLocalesService.getTranslate(member);
	}

	async loadDataSmartTable(storeId) {
		if (this.warehouseProducts$) {
			this.warehouseProducts$.unsubscribe();
			this.productsTable.selectedProducts = [];
		}

		this.warehouseProducts$ = this._warehouseProductsRouter
			.get(storeId)
			.pipe(takeUntil(this.ngDestroy$))
			.subscribe((p: WarehouseProduct[]) => {
				this.productsTable.loadDataSmartTable(p, storeId);
			});
	}

	async removeProducts(warehouseProducts: WarehouseProductViewModel[]) {
		if (this.warehouse) {
			this.loading = true;
			try {
				// One server write that takes out only these products: saving
				// the store copy would write back the stock and sold counts
				// it read, undoing orders placed since.
				await firstValueFrom(
					this._warehousesService.removeProductsById(
						this.warehouse.id,
						warehouseProducts.map((product) => product.id),
					),
				);
				const message = 'Selected products are deleted!';
				this._notifyService.success(message);
			} catch (error) {
				const message = `Can't remove products: ${error.message}`;
				this._notifyService.error(message);
			} finally {
				this.loading = false;
			}
		} else {
			const message = `Can't remove products`;
			this.loading = false;
			this._notifyService.error(message);
		}
	}

	ngOnDestroy(): void {
		console.warn('ProductsTableComponent destroyed');
	}
}
