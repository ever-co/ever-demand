import { of } from 'rxjs';
import WarehouseProduct from '@modules/server.common/entities/WarehouseProduct';
import { EditProductTypePopupPage } from './edit-product-type-popup';
// The NgModule gives the AOT test build the template scope of the popup.
import './edit-product-type-popup.module';

const WAREHOUSE_ID = '5c2f1e8d9e7a0b0012345601';
const WAREHOUSE_PRODUCT_ID = '5c2f1e8d9e7a0b0012345602';
const PRODUCT_ID = '5c2f1e8d9e7a0b0012345603';

/**
 * A warehouse product as the warehouse page passes it to the popup: the
 * product populated, the stock as it was when the merchant opened it.
 */
function openedWarehouseProduct(count: number): WarehouseProduct {
	return new WarehouseProduct({
		_id: WAREHOUSE_PRODUCT_ID,
		price: 1500,
		initialPrice: 1800,
		count,
		soldCount: 3,
		isManufacturing: true,
		isCarrierRequired: true,
		isDeliveryRequired: true,
		isProductAvailable: true,
		isTakeaway: false,
		product: {
			_id: PRODUCT_ID,
			title: [{ locale: 'en-US', value: 'Pizza' }],
			description: [{ locale: 'en-US', value: 'Margherita' }],
			details: [],
			images: [],
			categories: [],
		},
	} as any);
}

describe('EditProductTypePopupPage: saving a product', () => {
	let saveUpdated: ReturnType<typeof vi.fn>;
	let saveProduct: ReturnType<typeof vi.fn>;
	let dismiss: ReturnType<typeof vi.fn>;

	/** The popup opened on a product with `count` items in stock. */
	async function openPopup(count: number) {
		saveUpdated = vi.fn(
			async (_warehouseId: string, sent: unknown) => sent,
		);
		saveProduct = vi.fn(async (product: unknown) => product);
		dismiss = vi.fn();

		const warehouseProductsRouter = {
			saveUpdated,
			changeProductAvailability: vi.fn(),
		};
		const localeTranslateService = {
			currentLocale: 'en-US',
			isServiceStateValid: true,
			takeSelectedLang: () => 'en-US',
			getMemberValue: () => 'Pizza',
			setMemberValue: vi.fn(),
			assignPropertyValue: vi.fn(),
			getTranslate: vi.fn(),
		};

		const page = new EditProductTypePopupPage(
			warehouseProductsRouter as any,
			{ save: saveProduct } as any,
			warehouseProductsRouter as any,
			{ getCategories: () => of([]) } as any,
			{ dismiss } as any,
			{} as any,
			{} as any,
			localeTranslateService as any,
			{ getCurrentLang: () => 'en-US', get: () => of('') } as any,
		);
		page.warehouseProduct = openedWarehouseProduct(count);

		await page.ngOnInit();

		return page;
	}

	/** The Update button: resolves with what the popup sent to saveUpdated. */
	async function update(page: EditProductTypePopupPage) {
		page.updateProduct();

		await vi.waitFor(() => expect(dismiss).toHaveBeenCalled());
		expect(saveProduct).toHaveBeenCalledTimes(1);
		expect(saveUpdated).toHaveBeenCalledTimes(1);

		const [warehouseId, sent] = saveUpdated.mock.calls[0];
		expect(warehouseId).toBe(WAREHOUSE_ID);

		return sent;
	}

	beforeEach(() => localStorage.setItem('_warehouseId', WAREHOUSE_ID));
	afterEach(() => localStorage.clear());

	it('the merchant edits only the price: the stock read when the popup opened is not sent, so orders placed meanwhile keep the items they took', async () => {
		const page = await openPopup(10);
		const opened = page.warehouseProduct;

		page.warehouseProduct.price = 999;
		const sent = await update(page);

		expect(sent).not.toHaveProperty('count');
		// what socket.io puts on the wire
		expect(JSON.parse(JSON.stringify(sent))).not.toHaveProperty('count');
		expect(sent).toMatchObject({
			_id: WAREHOUSE_PRODUCT_ID,
			price: 999,
			isDeliveryRequired: true,
			isTakeaway: false,
			isProductAvailable: true,
		});
		expect(JSON.parse(JSON.stringify(sent)).product._id).toBe(PRODUCT_ID);

		// the popup's own object (the one the products list shows) keeps its count
		expect(page.warehouseProduct).toBe(opened);
		expect(sent).not.toBe(opened);
		expect(opened.count).toBe(10);
	});

	it('the merchant changes the stock: the new count is sent', async () => {
		const page = await openPopup(10);

		page.warehouseProduct.count = 15;
		page.warehouseProduct.price = 999;
		const sent = await update(page);

		expect(sent.count).toBe(15);
		expect(JSON.parse(JSON.stringify(sent)).count).toBe(15);
		expect(sent.price).toBe(999);
	});

	it('the merchant sets the stock to 0: the 0 is sent', async () => {
		const page = await openPopup(10);

		page.warehouseProduct.count = 0;
		const sent = await update(page);

		expect(sent.count).toBe(0);
	});
});
