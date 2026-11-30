import { of, throwError } from 'rxjs';
import Warehouse from '@modules/server.common/entities/Warehouse';
import WarehouseProduct from '@modules/server.common/entities/WarehouseProduct';
import { WarehouseProductsViewComponent } from './warehouse-products-view.component';

// The store page's top products remove a product with one server write
// (removeWarehouseProducts): saving the store copy it read wrote back every
// product's stock and sold count, undoing orders placed since (T-2932).
describe('WarehouseProductsViewComponent.removeProduct', () => {
	const storeId = 'store-1';
	let warehousesService: { removeProductsById: ReturnType<typeof vi.fn> };
	let toaster: { pop: ReturnType<typeof vi.fn> };
	let component: WarehouseProductsViewComponent;

	const warehouseProduct = new WarehouseProduct({
		_id: 'warehouse-product-1',
		price: 10,
		initialPrice: 12,
		count: 3,
		product: 'product-a',
	} as any);

	beforeEach(() => {
		warehousesService = {
			removeProductsById: vi.fn(() =>
				of({ data: { removeWarehouseProducts: true } }),
			),
		};
		toaster = { pop: vi.fn() };

		component = new WarehouseProductsViewComponent(
			{} as any,
			{} as any,
			{} as any,
			toaster as any,
			warehousesService as any,
		);
		component.warehouse = new Warehouse({
			_id: storeId,
			barcodeData: storeId,
			products: [],
		} as any);
	});

	it('removes the product by its product id, and does not save the store', async () => {
		await component.removeProduct(warehouseProduct);

		expect(warehousesService.removeProductsById).toHaveBeenCalledWith(
			storeId,
			['product-a'],
		);
		expect(toaster.pop).not.toHaveBeenCalled();
	});

	it('says so when the server refuses', async () => {
		warehousesService.removeProductsById.mockReturnValue(
			throwError(() => new Error('refused')),
		);

		await component.removeProduct(warehouseProduct);

		expect(toaster.pop).toHaveBeenCalledWith(
			'error',
			expect.stringContaining('refused'),
		);
	});
});
