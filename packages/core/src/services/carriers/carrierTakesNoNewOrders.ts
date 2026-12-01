import type Carrier from '@modules/server.common/entities/Carrier';
import CarrierStatus from '@modules/server.common/enums/CarrierStatus';
import { TenantContext } from '../../tenant/tenant-context';

/**
 * Whether the caller is a carrier login (the carrier app) whose carrier takes
 * no new orders and is offered none: an admin blocked it (banned from work)
 * or set it inactive (fired), or the carrier is missing or deleted. Its login
 * keeps working, so it can finish or give back the orders it already has
 * (CarriersOrdersService), but it takes no new order (selectedForDelivery)
 * and sees none offered for work, with their customers' names, phones and
 * addresses (GeoLocationsOrdersService).
 *
 * Admins and the server's own calls are never refused here, and neither is
 * an active carrier, Online or Offline.
 */
export function carrierLoginTakesNoNewOrders(
	carrier:
		Pick<Carrier, 'status' | 'isActive' | 'isDeleted'> | null | undefined,
): boolean {
	if (TenantContext.actor()?.role !== 'carrier') {
		return false;
	}

	return (
		carrier == null ||
		carrier.isDeleted === true ||
		carrier.status === CarrierStatus.Blocked ||
		carrier.isActive === false
	);
}
