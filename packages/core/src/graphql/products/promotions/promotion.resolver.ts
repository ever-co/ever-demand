import { Resolver, Query, Mutation } from '@nestjs/graphql';
import { ForbiddenException } from '@nestjs/common';
import { IPromotionCreateObject } from '@modules/server.common/interfaces/IPromotion';
import { PromotionService } from '../../../services/products/PromotionService';
import Promotion from '@modules/server.common/entities/Promotion';
import { GraphQLAccess, isAllowed } from '../../access/graphql-access';
import { TenantContext } from '../../../tenant/tenant-context';

/**
 * The own-record rule of the access table on a promotion's store: a store
 * login (the merchant app) writes its own store's promotions only, admins
 * those of every store of their tenant (T-2968). GRAPHQL_ACCESS checks the
 * role of the four promotion writes; the store is not an argument of theirs
 * but part of the input or of the stored promotion, so it is checked here,
 * before anything is written.
 */
const OWN_STORE: GraphQLAccess = {
	roles: ['admin', 'warehouse'],
	ownRecord: { roles: ['warehouse'], arg: 'warehouseId' },
};

function assertOwnStore(operation: string, warehouseId: unknown): void {
	if (!isAllowed(OWN_STORE, TenantContext.current(), { warehouseId })) {
		throw new ForbiddenException(`Not allowed: ${operation}`);
	}
}

/** The store of an input (`warehouse: { _id }`); left as sent, so the rule only takes a plain id. */
function inputStoreId(warehouse: unknown): unknown {
	return warehouse != null && typeof warehouse === 'object'
		? (warehouse as { _id?: unknown })._id
		: warehouse;
}

/** The id of the store a stored promotion belongs to. */
function storeOf(promotion: Promotion): string | undefined {
	const warehouse: any = promotion?.warehouse;
	const id = warehouse?._id ?? warehouse;
	return id == null ? undefined : String(id);
}

@Resolver('Promotion')
export class PromotionResolver {
	constructor(private readonly _promotionService: PromotionService) {}

	@Query('promotions')
	async getPromotions(_context, { findInput }) {
		return this._promotionService.getAllPromotions(findInput ?? {});
	}

	@Mutation('createPromotion')
	async createPromotion(
		_,
		{ createInput }: { createInput: IPromotionCreateObject }
	): Promise<Promotion> {
		assertOwnStore('createPromotion', inputStoreId(createInput?.warehouse));

		const result = await this._promotionService.createPromotion(createInput);

		// The service answers { success, message, data }. The mutation returns a
		// Promotion, so a refused input has to reach the client as an error (it
		// used to come back as a Promotion with every field null, which the
		// merchant app showed as a success), and a created one as itself.
		if (!result.success) {
			throw new Error(result.message);
		}

		return result.data;
	}

	@Mutation()
	async removePromotion(_, { id }: { id: string }): Promise<void> {
		const promotion = await this._promotionService.throwIfNotExists(id);
		assertOwnStore('removePromotion', storeOf(promotion));

		return this._promotionService.remove(id);
	}

	/** Refused as a whole when one of the promotions is another store's. */
	@Mutation()
	async removePromotionsByIds(_, { ids }: { ids: string[] }): Promise<void> {
		const promotions = await this._promotionService.find({
			_id: { $in: ids },
			isDeleted: { $eq: false },
		});

		for (const promotion of promotions) {
			assertOwnStore('removePromotionsByIds', storeOf(promotion));
		}

		const promotionsIds = promotions.map((p) => p.id);

		return this._promotionService.removeMultipleByIds(promotionsIds);
	}

	/** Also refuses a store login moving its promotion to another store. */
	@Mutation('updatePromotion')
	async updatePromotion(
		_,
		{ id, updateInput }: { id; updateInput }
	): Promise<Promotion> {
		const promotion = await this._promotionService.throwIfNotExists(id);
		assertOwnStore('updatePromotion', storeOf(promotion));

		if (updateInput?.warehouse !== undefined) {
			assertOwnStore(
				'updatePromotion',
				inputStoreId(updateInput.warehouse),
			);
		}

		return this._promotionService.updatePromotion(id, updateInput);
	}
}
