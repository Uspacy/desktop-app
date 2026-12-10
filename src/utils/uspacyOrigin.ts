import isDev from 'electron-is-dev';

// Sign-in and portal hosts: auth.uspacy.<cluster>, <portal>.uspacy.<cluster>, *.staging.uspacy.tech
const USPACY_DOMAINS = ['uspacy.com', 'uspacy.ua', 'uspacy.pl', 'uspacy.com.br', 'uspacy.eu', 'uspacy.tech', 'uspacy.io'];

// True for https URLs or origins on a Uspacy host, and for http://localhost in development
export const isUspacyUrl = (value: string) => {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (isDev && url.protocol === 'http:' && url.hostname === 'localhost') return true;
	return url.protocol === 'https:' && USPACY_DOMAINS.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
};
