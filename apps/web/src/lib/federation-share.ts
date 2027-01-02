export function isFederationShareEnabled(): boolean {
  return typeof document !== 'undefined'
    && Boolean(document.querySelector('meta[name="aod-federation-import"][content="enabled"]'));
}
