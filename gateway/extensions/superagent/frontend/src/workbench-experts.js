__def('js/workbench-experts.js', function (exports, __req) {
  'use strict';
  const { esc } = __req('js/ui.js');

  function displayName(room, directory, id, version) {
    const matches = expert => expert.id === id && (!version || expert.profileVersion === version);
    const assigned = room.configuration?.experts?.find(matches);
    const profileVersion = version || assigned?.profileVersion;
    const profile = directory.find(expert => expert.id === id && (!profileVersion || expert.profileVersion === profileVersion));
    if (assigned?.name && assigned.name !== profile?.title) return assigned.name;
    return profile?.name || assigned?.name || id;
  }

  exports.displayName = displayName;
  exports.executorLine = function (room, directory, executor) {
    if (!executor?.id || !executor.version) return '';
    return '<p>实际执行：' + esc(displayName(room, directory, executor.id, executor.version)) +
      ' · ' + esc(executor.version) + '</p>';
  };
});
