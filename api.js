'use strict';

module.exports = {
  async getStatus({ homey }) {
    return homey.app.getStatus();
  },

  async setToken({ homey, body }) {
    return homey.app.setToken(body && body.token);
  },

  async reload({ homey, body }) {
    return homey.app.reload(body || {});
  },

  async logout({ homey }) {
    return homey.app.logout();
  },

  async getLog({ homey }) {
    return homey.app.logger.get();
  },

  async clearLog({ homey }) {
    homey.app.logger.clear();
    return true;
  },
};
