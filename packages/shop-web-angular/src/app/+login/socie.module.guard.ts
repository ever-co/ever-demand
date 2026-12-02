import { Injectable } from '@angular/core';
import {
	Router,
	CanActivate,
	ActivatedRouteSnapshot,
	RouterStateSnapshot,
} from '@angular/router';
import { Store } from 'app/services/store';

/**
 * The landing of the social sign-in redirect (`login/socie/:id`).
 *
 * An id in the URL grants nothing: customer data takes the customer's login
 * token (ids are guessable), so the guard no longer stores the id from the
 * link. The social callback does not deliver a token yet (follow-up: the
 * server signs one like AuthService.issueToken); until then the link only
 * continues a session that already holds that customer's token.
 */
@Injectable()
export class SocieModuleGuard implements CanActivate {
	constructor(
		private readonly router: Router,
		private readonly store: Store
	) {}

	canActivate(
		route: ActivatedRouteSnapshot,
		state: RouterStateSnapshot
	): boolean {
		const id = route.params['id'];
		if (id) {
			const ownSession = !!this.store.token && this.store.userId === id;

			this.router.navigate([ownSession ? 'products' : 'login']);
			return false;
		}
		return true;
	}
}
