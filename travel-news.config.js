module.exports = {
  apps: [{
    name: 'blog-travel-news-worker',
    cwd: __dirname,
    script: 'travel-news/worker.js',
    exec_mode: 'fork',
    instances: 1,
    restart_delay: 60000,
    kill_timeout: 180000,
    watch: false,
  }],
};
