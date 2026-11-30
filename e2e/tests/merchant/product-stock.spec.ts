import { expect, Locator, Page, test } from '@playwright/test';
import {
	addProductToStore,
	createCustomer,
	createProduct,
	createStore,
	Store,
} from '../carrier/fixtures';
import { adminToken, gql } from '../helpers';

/**
 * A merchant edits a product in the edit popup while a customer orders it. The popup
 * read the stock when it opened, and the order takes items from the stock meanwhile:
 * saving a new price must keep the items the order took, and a stock the merchant
 * sets must still be written. Against a running API (GraphQL and socket.io).
 */

/** A fresh store with 50 items of a new product, and a customer. */
async function storeWithProduct() {
	const store = await createStore();
	const product = await createProduct();
	await addProductToStore(store.id, product.id);
	const customer = await createCustomer();

	return { store, product, customer };
}

/** Stock, sold count and price of the store's product, read through the API. */
async function stored(storeId: string, productId: string) {
	const res = await gql<{
		getProductsWithPagination: {
			count: number;
			soldCount: number;
			price: number;
			product: { id: string };
		}[];
	}>(
		`query Products($id: String!) {
			getProductsWithPagination(id: $id) { count soldCount price product { id } }
		}`,
		{ id: storeId },
		await adminToken(),
	);
	if (res.errors?.length || !res.data) {
		throw new Error(
			`reading the store products failed: ${JSON.stringify(res.errors)}`,
		);
	}

	const { count, soldCount, price } = res.data.getProductsWithPagination.find(
		(warehouseProduct) => warehouseProduct.product.id === productId,
	)!;

	return { count, soldCount, price };
}

/** The customer orders `count` items of the product. */
async function order(
	storeId: string,
	customerId: string,
	productId: string,
	count: number,
) {
	const res = await gql(
		`mutation CreateOrder($createInput: OrderCreateInput!) {
			createOrder(createInput: $createInput) { id }
		}`,
		{
			createInput: {
				userId: customerId,
				warehouseId: storeId,
				products: [{ count, productId }],
				orderType: 0, // delivery
			},
		},
		await adminToken(),
	);
	if (res.errors?.length) {
		throw new Error(`the order failed: ${JSON.stringify(res.errors)}`);
	}
}

async function login(page: Page, store: Store) {
	await page.goto('/login');
	await page.getByPlaceholder('Username').fill(store.username);
	await page.getByPlaceholder('Password').fill(store.password);
	await page.locator('button.login-button').click();
	await expect(page).toHaveURL(/\/warehouse$/);
}

/** Opens the edit popup of the store's only product from "All" products. */
async function openEditPopup(page: Page, stockShown: number): Promise<Locator> {
	await page.locator('.products-container button.all').click();
	const card = page.locator('merchant-all-products .product-card').first();
	await expect(card).toBeVisible({ timeout: 30_000 });
	await card.locator('a.edit-button').click();

	const popup = page.locator('.edit-product-type-popup');
	await expect(popup).toBeVisible();
	// the stock as the popup read it when it opened
	await expect(popup.getByPlaceholder('0 to just create')).toHaveValue(
		String(stockShown),
	);

	return popup;
}

async function save(popup: Locator) {
	await popup.locator('button.button-brand').click();
	// the popup closes once the product is saved
	await expect(popup).toBeHidden({ timeout: 20_000 });
}

test('saving a new price keeps the items an order took while the popup was open', async ({
	page,
}) => {
	const { store, product, customer } = await storeWithProduct();
	await login(page, store);

	const popup = await openEditPopup(page, 50);

	// a customer orders 2 while the merchant edits the product
	await order(store.id, customer.id, product.id, 2);
	expect(await stored(store.id, product.id)).toMatchObject({
		count: 48,
		soldCount: 2,
	});

	// the merchant changes only the price
	await popup.getByPlaceholder('$').fill('19');
	await save(popup);

	await expect
		.poll(async () => (await stored(store.id, product.id)).price)
		.toBe(19);
	expect(await stored(store.id, product.id)).toEqual({
		count: 48,
		soldCount: 2,
		price: 19,
	});
});

test('a stock the merchant sets in the popup is written', async ({ page }) => {
	const { store, product, customer } = await storeWithProduct();
	await order(store.id, customer.id, product.id, 2);
	await login(page, store);

	const popup = await openEditPopup(page, 48);

	await popup.getByPlaceholder('0 to just create').fill('30');
	await save(popup);

	await expect
		.poll(async () => (await stored(store.id, product.id)).count)
		.toBe(30);
	expect(await stored(store.id, product.id)).toEqual({
		count: 30,
		soldCount: 2,
		price: 12,
	});
});
