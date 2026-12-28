module.exports = {
  apps: [{
    name: 'blog-travel-news-worker',
    cwd: __dirname,
    script: 'travel-news/worker.js',
    exec_mode: 'fork',
    instances: 1,
    restart_delay: 60000,
    // Allow an in-flight source check and both 120 s model requests to finish.
    kill_timeout: 300000,
    watch: false,
  }],
};
