import mongoose from "mongoose";
import { User } from "../models/user.model.js";
import { Company } from "../models/company.model.js";

// The AI job assistant used to stamp this on a job whenever it could not find
// the manager's company, so many jobs were saved under a company that does not
// exist. Clients still running the old bundle may keep sending it; treat it as
// "no company given" instead of saving it.
export const PLACEHOLDER_COMPANY_NAME = "Zepul Pro Company";

/**
 * The company a manager's new job belongs to, or null when that is not clear.
 *
 * A manager is linked to companies in different ways depending on how the
 * account was set up: ProRecruiter onboarding records their own company in
 * `user.companys`, while an admin assigning a manager to a client company
 * records it in `user.assignedCompany` / `company.assignedManagers` (older
 * records use `company.assignedTo` or `company.userId`).
 *
 * Their own company always wins. Otherwise an assigned company is used only
 * when there is exactly one: a manager working several client companies could
 * be hiring for any of them, and a blank company is better than a wrong one.
 */
export const findManagerCompany = async (managerId) => {
    if (!managerId || !mongoose.isValidObjectId(managerId)) return null;

    const user = await User.findById(managerId).select("companys assignedCompany");
    if (!user) return null;

    if (user.companys?.length) {
        const own = await Company.findById(user.companys[0]);
        if (own) return own;
    }

    const assigned = await Company.find({
        $or: [
            { _id: { $in: user.assignedCompany || [] } },
            { userId: user._id },
            { assignedManagers: user._id },
            { "assignedTo.managerId": user._id },
        ],
    }).limit(2);
    return assigned.length === 1 ? assigned[0] : null;
};
