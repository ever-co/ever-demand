import { of, throwError } from 'rxjs';
import Warehouse from '@modules/server.common/entities/Warehouse';
import { ProductsTableComponent } from './products-table.component';

// The store page's products table removes products with one server write
// (removeWarehouseProducts): saving the store copy it read wrote back every
// product's stock and sold count, undoing orders placed since (T-2932).
describe('ProductsTableComponent.removeProducts', () => {
	const storeId = 'store-1';
	let warehousesService: { removeProductsById: ReturnType<typeof vi.fn> };
	let notify: {
		success: ReturnType<typeof vi.fn>;
		error: ReturnType<typeof vi.fn>;
	};
	let component: ProductsTableComponent;

	beforeEach(() => {
		warehousesService = {
			removeProductsById: vi.fn(() =>
				of({ data: { removeWarehouseProducts: true } }),
			),
		};
		notify = { success: vi.fn(), error: vi.fn() };

		component = new ProductsTableComponent(
			{} as any,
			{} as any,
			{} as any,
			notify as any,
			{} as any,
			warehousesService as any,
		);
		component.warehouse = new Warehouse({
			_id: storeId,
			barcodeData: storeId,
			products: [],
		} as any);
	});

	it('removes the selected products by product id, and does not save the store', async () => {
		await component.removeProducts([
			{ id: 'product-a' },
			{ id: 'product-b' },
		] as any);

		expect(warehousesService.removeProductsById).toHaveBeenCalledWith(
			storeId,
			['product-a', 'product-b'],
		);
		expect(notify.success).toHaveBeenCalled();
		expect(notify.error).not.toHaveBeenCalled();
		expect(component.loading).toBe(false);
	});

	it('says so when the server refuses', async () => {
		warehousesService.removeProductsById.mockReturnValue(
			throwError(() => new Error('refused')),
		);

		await component.removeProducts([{ id: 'product-a' }] as any);

		expect(notify.error).toHaveBeenCalledWith(
			expect.stringContaining('refused'),
		);
		expect(notify.success).not.toHaveBeenCalled();
		expect(component.loading).toBe(false);
	});
});
