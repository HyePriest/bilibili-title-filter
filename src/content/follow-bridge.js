(() => {
  'use strict';
  // Keep the site's DynUpList and its change handler. Only supply the visible
  // slice of follows, so hundreds of hidden avatars aren't fetched on startup.
  let original;
  document.addEventListener('btf:up-list', event => {
    const bar = event.target;
    if (!bar.matches?.('.bili-dyn-up-list')) return;
    let vm = bar.__vue__ || bar.closest('.bili-dyn-home--member')?.__vue__;
    while (vm && typeof vm.handleSelectUp !== 'function') vm = vm.$parent;
    if (!vm || !Array.isArray(vm.upList) || !vm.upListMore || vm.upListMore.loading) return;
    if (!event.detail) {
      if (original?.vm === vm) {
        vm.upList = original.list;
        vm.upListMore.value = original.more;
      }
      original = null;
      return;
    }
    const list = JSON.parse(event.detail);
    if (!Array.isArray(list) || list.length < 2) return;
    if (original?.vm !== vm) original = {vm, list: vm.upList, more: vm.upListMore.value};
    vm.upListMore.value = false;
    vm.upList = list;
    event.preventDefault();
  });
})();
