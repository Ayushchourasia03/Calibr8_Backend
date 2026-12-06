import { Router } from "express";
import { getCompanies, getCompanyProblems } from "../controllers/company.controller.js";

const router = Router();

// Company interview data is public catalog metadata.
router.get("/", getCompanies);
router.get("/:slug/problems", getCompanyProblems);

export default router;
