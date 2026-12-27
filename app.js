const express = require("express");
const logger = require("morgan");
const cors = require("cors");
const mongoose = require("mongoose");
const dotenv = require("dotenv");
dotenv.config();

// Connection URL
// const url = 'mongodb://localhost:27017';
// const client = new MongoClient(url);
// Database Name
// const dbName = "Blog-YourPriceBooking";
// DB_SERVER = mongodb://127.0.0.1:27017/Blog-YourPriceBooking

const swaggerUi = require("swagger-ui-express");
const swaggerDocument = require("./swagger.json");
const { DB_HOST, DB_SERVER, APP_PORT = 4500 } = process.env;

const postRouter = require("./routes/post");
const authorRouter = require("./routes/author");
const countryRouter = require("./routes/country");
const legacyArticleBodyError = require("./middelwares/legacyArticleBodyError");

const app = express();
require("./utils/articlePhotoBatches").startCleanup();
const formatsLogger = app.get("env") === "development" ? "dev" : "short";

app.use(logger(formatsLogger));
app.use(
  cors({
    origin: [
      "https://admin2-alpha.vercel.app",
      "http://localhost:3000",
      "https://www.thewandered.com",
      "https://ypbooking.chost.com.ua",
      "https://thewandered.com",
    ],
    credentials: true,
  }),
);
// Authenticate news desk commands before parsing. The ordinary blog stays independent.
if (process.env.TRAVEL_NEWS_ENABLED === "true") {
  const { travelNewsRouter } = require("./routes/travelNews");
  app.use("/blog/api/travel-news", travelNewsRouter(() => mongoose.connection.db));
}

app.use(express.json());

app.use("/blog/api/post", postRouter);
app.use("/blog/api/author", authorRouter);
app.use("/blog/api/country", countryRouter);

app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerDocument));

app.use((req, res) => {
  res.status(404).json({ message: "Not found" });
});

app.use(legacyArticleBodyError);

app.use((err, req, res, next) => {
  const { status = 500, message = "Server error" } = err;
  res.status(status).json({ message: err.message });
});

mongoose.set("strictQuery", false);

mongoose
  //.connect(DB_HOST)
  .connect(DB_SERVER)
  .then(() =>
    app.listen(APP_PORT, () => {
      console.log(
        `server is running in port ${APP_PORT} and Database connection successful`,
      );
    }),
  )
  .catch((error) => {
    console.log(error.message);
    console.log("DB don't connect");
    process.exit(1);
  });
