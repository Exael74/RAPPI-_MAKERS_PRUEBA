/* Base de la API según el entorno. En local se usa el backend de desarrollo;
 * en producción, la Function URL de AWS Lambda. (?api=... sigue teniendo prioridad.) */
(function () {
  var local = ["localhost", "127.0.0.1", ""].indexOf(location.hostname) >= 0;
  window.__API_BASE__ = window.__API_BASE__ || (local ? "http://localhost:8000" : "__PROD_API_BASE__");
})();
