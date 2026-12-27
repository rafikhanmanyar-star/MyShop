import { pageShop, scopeKey } from '../../services/channel';
import { workOwner } from '../../services/mobileSession';

export function getSearchSessionId(): string {
    try {
        const slug = pageShop() || '';
        const SK = 'myshop_search_session_id:' + (workOwner(slug) ?? scopeKey(slug)+':guest');
        let id = sessionStorage.getItem(SK);
        if (!id) {
            id = `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
            sessionStorage.setItem(SK, id);
        }
        return id;
    } catch {
        return `s_${Date.now()}`;
    }
}
