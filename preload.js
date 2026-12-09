'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('foolDesktop', {
  isDesktop: true,
  platform: process.platform,
  getPathForFile: function (file) {
    try {
      return webUtils.getPathForFile(file);
    } catch (e) {
      return '';
    }
  },
  chooseFolder: function () {
    return ipcRenderer.invoke('fool:chooseFolder');
  },
  openPath: function (p) {
    return ipcRenderer.invoke('fool:openPath', p);
  },
  quitApp: function () {
    return ipcRenderer.invoke('fool:quit');
  }
});
