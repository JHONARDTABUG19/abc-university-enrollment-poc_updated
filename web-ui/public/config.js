// Single place to point the portal at the API Gateway (Kong).
// If you open this file from a machine other than the one running
// `docker compose up`, change this to that machine's address.
window.APP_CONFIG = {
  API_BASE: window.location.protocol + '//' + window.location.hostname + ':8000'
};
