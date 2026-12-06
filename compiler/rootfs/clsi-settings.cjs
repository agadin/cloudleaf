// Cloudleaf overrides for services/clsi (loaded via OVERLEAF_CONFIG and deep-merged
// over services/clsi/config/settings.defaults.cjs). Local command runner only.
module.exports = {
  internal: {
    clsi: { port: 3013, host: '127.0.0.1' },
    load_balancer_agent: { report_load: false, load_port: 3048, local_port: 3049 },
  },
  clsi: {
    // false => clsi linearises output.pdf with qpdf (helps pdf.js range loading).
    optimiseInDocker: false,
  },
  compileConcurrencyLimit: 4,
}
