import { injectable } from 'inversify';
import { routerName } from '@pyro/io';
import { DBService } from '@pyro/db-server';
import IService from '../IService';
import Promotion from '@modules/server.common/entities/Promotion';
import { createEverLogger } from '../../helpers/Log';
import Logger from 'bunyan';
import { IPromotionCreateObject } from '@modules/server.common/interfaces/IPromotion';
import { first } from 'rxjs/operators';
import _ = require('lodash');
import {
	assertValidPromotionInput,
	promotionWindowDependency,
} from './promotionValidation';

@injectable()
@routerName('promotion')
export class PromotionService extends DBService<Promotion> implements IService {
	public readonly DBObject: any = Promotion;

	protected readonly log: Logger = createEverLogger({
		name: 'productsCategoriesService',
	});

	async createPromotion(promotion: IPromotionCreateObject): Promise<any> {
		let data: any;

		try {
			assertValidPromotionInput(promotion);

			data = await this.create(promotion);

			return {
				success: true,
				message: `Successfully created promotion ${data.title || ''}`,
				data,
			};
		} catch (error) {
			return {
				success: false,
				message: error.message,
			};
		}
	}

	async getAllPromotions(findInput: { warehouse: string }): Promise<any[]> {
		const warehousePromotions = await this.Model.find({
			warehouse: { $eq: findInput.warehouse },
			isDeleted: { $eq: false },
		})
			.select({
				title: 1,
				description: 1,
				active: 1,
				promoPrice: 1,
				activeFrom: 1,
				activeTo: 1,
				image: 1,
				product: 1,
				warehouse: 1,
				purchasesCount: 1,
			})
			.lean()
			.exec();

		return _.map(warehousePromotions, (p) => {
			return {
				...p,
				warehouseId: p.warehouse,
				productId: p.product,
			};
		});
	}

	/**
	 * Validates the update against the stored promotion, then writes it. When
	 * the update changes one end of the active window, the write only applies
	 * if the other end is still what was validated against, so two
	 * overlapping edits cannot leave a reversed window behind.
	 */
	async updatePromotion(id: string, updateInput: any): Promise<Promotion> {
		const existing = await this.throwIfNotExists(id);
		const input = updateInput ?? {};

		assertValidPromotionInput(input, existing);

		const dependency = promotionWindowDependency(input, existing);

		if (!dependency) {
			return this.update(id, input);
		}

		const updated = await this.updateOne(
			{
				_id: id,
				isDeleted: { $eq: false },
				[dependency.field]: dependency.value,
			} as any,
			input
		);

		if (!updated) {
			throw new Error(
				`Promotion with id '${id}' was changed by someone else, please try again!`
			);
		}

		return updated;
	}

	async throwIfNotExists(promotionId: string): Promise<Promotion> {
		const promotion = await this.get(promotionId).pipe(first()).toPromise();

		if (!promotion || promotion.isDeleted) {
			throw Error(`Promotion with id '${promotionId}' does not exist!`);
		}

		return promotion;
	}
}
