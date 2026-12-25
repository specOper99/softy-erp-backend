/** CommonJS p-limit stub for Jest e2e under --experimental-vm-modules. */
function pLimit(_concurrency) {
  return function run(fn) {
    return fn();
  };
}

module.exports = pLimit;
module.exports.default = pLimit;
