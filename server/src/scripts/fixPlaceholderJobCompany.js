// Repair jobs saved with the "Zepul Pro Company" placeholder instead of the
// manager's real company (see utils/managerCompany.js).
//
//   node src/scripts/fixPlaceholderJobCompany.js          # dry run: report only
//   node src/scripts/fixPlaceholderJobCompany.js --apply  # write the fixes
//
// Jobs whose company cannot be determined (no manager, or a manager with no
// company or several assigned companies) are listed and left unchanged, for
// someone to fix by hand.
import mongoose from "mongoose";
import ServerConfig from "../config/ServerConfig.js";
import { Job } from "../models/job.model.js";
import { Company } from "../models/company.model.js";
import { findManagerCompany, PLACEHOLDER_COMPANY_NAME } from "../utils/managerCompany.js";

const apply = process.argv.includes("--apply");

const run = async () => {
    await mongoose.connect(ServerConfig.DB_URL);
    console.log(`Connected. Mode: ${apply ? "APPLY" : "DRY RUN"}`);

    const jobs = await Job.find({ company: PLACEHOLDER_COMPANY_NAME })
        .select("_id jobtitle managerId companyId createdAt")
        .lean();
    console.log(`Found ${jobs.length} job(s) with company "${PLACEHOLDER_COMPANY_NAME}".`);

    const fixed = [];
    const unresolved = [];
    for (const job of jobs) {
        // A companyId that points at a real company is the most direct answer.
        let company = job.companyId ? await Company.findById(job.companyId) : null;
        if (!company) company = await findManagerCompany(job.managerId);

        if (!company) {
            unresolved.push(job);
            continue;
        }
        fixed.push({ job, company });
        if (apply) {
            await Job.updateOne({ _id: job._id }, { $set: { company: company.name, companyId: company._id } });
        }
    }

    console.log(`\n${apply ? "Fixed" : "Would fix"} ${fixed.length} job(s):`);
    for (const { job, company } of fixed) {
        console.log(`  ${job._id}  "${job.jobtitle}"  ->  ${company.name}`);
    }
    console.log(`\nCould not determine a company for ${unresolved.length} job(s) (left unchanged):`);
    for (const job of unresolved) {
        console.log(`  ${job._id}  "${job.jobtitle}"  managerId=${job.managerId || "none"}`);
    }
    if (!apply && fixed.length) console.log("\nRe-run with --apply to write these changes.");
};

run()
    .catch((err) => {
        console.error("Backfill failed:", err);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
