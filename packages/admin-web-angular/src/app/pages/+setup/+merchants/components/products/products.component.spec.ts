import { of, throwError } from 'rxjs';
import { SetupMerchantProductsComponent } from './products.component';

// The merchant setup's products step removes a product with one server write
// (removeWarehouseProducts): saving the store copy it read wrote back every
// product's stock and sold count, undoing orders placed since (T-2932).
describe('SetupMerchantProductsComponent.removeProduct', () => {
	const storeId = 'store-1';
	let warehousesService: { removeProductsById: ReturnType<typeof vi.fn> };
	let notify: { error: ReturnType<typeof vi.fn> };
	let component: SetupMerchantProductsComponent;

	beforeEach(() => {
		warehousesService = {
			removeProductsById: vi.fn(() =>
				of({ data: { removeWarehouseProducts: true } }),
			),
		};
		notify = { error: vi.fn() };

		component = new SetupMerchantProductsComponent(
			{} as any,
			notify as any,
			{} as any,
			warehousesService as any,
		);
		component.storeId = storeId;
	});

	it('removes the product by its product id, and does not save the store', async () => {
		await component.removeProduct({ data: { id: 'product-a' } });

		expect(warehousesService.removeProductsById).toHaveBeenCalledWith(
			storeId,
			['product-a'],
		);
		expect(notify.error).not.toHaveBeenCalled();
	});

	it('says so when the server refuses', async () => {
		warehousesService.removeProductsById.mockReturnValue(
			throwError(() => new Error('refused')),
		);

		await component.removeProduct({ data: { id: 'product-a' } });

		expect(notify.error).toHaveBeenCalledWith(
			expect.stringContaining('refused'),
		);
	});
});
