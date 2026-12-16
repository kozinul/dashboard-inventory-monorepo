import { Request, Response, NextFunction } from 'express';
import { User } from '../models/user.model.js';
import { CreateUserSchema } from '@dashboard/schemas'; // Assuming this export exists or we fix it to allow import
// If @dashboard/schemas is not linked yet, this might fail in strict compilation, but code is correct.
import { revokeSessions } from '../services/telegramSession.service.js';

export const getTechnicians = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const filter: any = {
            role: { $in: ["technician", "dept_admin", "manager", "superuser", "admin"] }
        };
        if (req.user && req.user.role !== 'superuser') {
            filter.branchId = (req.user as any).branchId;
        }
        const users = await User.find(filter).select("_id name department role branchId email").populate("branchId");
        res.json(users);
    } catch (error) {
        next(error);
    }
};

export const getUsers = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const filter: any = {};

        // RBAC: Non-superuser users only see users from their branch
        if (req.user && req.user.role !== 'superuser') {
            filter.branchId = (req.user as any).branchId;
        }

        const users = await User.find(filter).select('-password').populate('branchId');
        res.json(users);
    } catch (error) {
        next(error);
    }
};

export const getUser = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const user = await User.findById(req.params.id).select('-password').populate('branchId');
        if (!user) {
            res.status(404);
            throw new Error('User not found');
        }

        // RBAC: Non-superuser users can only view users from their branch
        if (req.user && req.user.role !== 'superuser') {
            const userBranchId = (req.user as any).branchId?.toString() || (req.user as any).branchId;
            const targetUserBranchId = user.branchId?._id?.toString() || user.branchId?.toString();

            if (userBranchId !== targetUserBranchId) {
                res.status(403);
                throw new Error('Access denied: User belongs to another branch');
            }

            // Department check for managers
            if (req.user.role === 'manager' || req.user.role === 'dept_admin') {
                const isDeptMatch =
                    (user.departmentId && req.user.departmentId && user.departmentId.toString() === req.user.departmentId.toString()) ||
                    (user.department && req.user.department && user.department === req.user.department);

                if (!isDeptMatch) {
                    res.status(403);
                    throw new Error('Access denied');
                }
            }
        }

        res.json(user);
    } catch (error) {
        next(error);
    }
};

export const createUser = async (req: Request, res: Response, next: NextFunction) => {
    try {
        // Validate with Zod
        const validatedData = CreateUserSchema.parse(req.body);

        const userExists = await User.findOne({ email: validatedData.email });
        if (userExists) {
            res.status(400);
            throw new Error('User already exists');
        }

        const user = await User.create(validatedData);

        res.status(201).json({
            _id: user._id,
            email: user.email,
            name: user.name,
            role: user.role,
            managedDepartments: user.managedDepartments
        });
    } catch (error) {
        next(error);
    }
};

export const updateUser = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const user = await User.findById(req.params.id);

        if (!user) {
            res.status(404);
            throw new Error('User not found');
        }

        // Protect Superuser from being edited
        if (user.role === 'superuser') {
            res.status(403);
            throw new Error('Superuser cannot be edited');
        }

        // RBAC: Non-superuser users can only edit users from their branch
        if (req.user && req.user.role !== 'superuser') {
            const userBranchId = (req.user as any).branchId?.toString() || (req.user as any).branchId;
            const targetUserBranchId = user.branchId?._id?.toString() || user.branchId?.toString();

            if (userBranchId !== targetUserBranchId) {
                res.status(403);
                throw new Error('Access denied: You can only edit users from your branch');
            }

            // Managers/Dept Admins can only edit users from their department
            if (req.user.role === 'manager' || req.user.role === 'dept_admin') {
                const isDeptMatch =
                    (user.departmentId && req.user.departmentId && user.departmentId.toString() === req.user.departmentId.toString()) ||
                    (user.department && req.user.department && user.department === req.user.department);

                if (!isDeptMatch) {
                    res.status(403);
                    throw new Error('You can only edit users from your department');
                }
                // Prevent changing department to one you don't own
                if (req.body.departmentId && req.body.departmentId !== req.user.departmentId) {
                    if (req.user.departmentId) {
                        req.body.departmentId = req.user.departmentId;
                    } else {
                        res.status(403);
                        throw new Error('You cannot transfer users to other departments');
                    }
                }
            }

            // Non-admin users cannot change branchId
            delete req.body.branchId;
        }

        // Capture pre-update active state for the session-revocation hook
        // below (a deactivation transition must revoke live Telegram
        // session assertions; no status change = no redundant revocation).
        const wasActive = user.status === 'Active' && user.isActive !== false;

        user.name = req.body.name || user.name;
        user.email = req.body.email || user.email;
        user.department = req.body.department || user.department;
        user.departmentId = req.body.departmentId || user.departmentId;
        user.designation = req.body.designation || user.designation;
        user.status = req.body.status || user.status;
        user.role = req.body.role || user.role;
        user.branchId = req.body.branchId || user.branchId;
        user.avatarUrl = req.body.avatarUrl || user.avatarUrl;

        // Update managed departments if provided
        if (req.body.managedDepartments) {
            user.managedDepartments = req.body.managedDepartments;
        }

        if (req.body.password) {
            user.password = req.body.password;
        }

        const updatedUser = await user.save();

        // Deactivation hook: when the account transitions out of the active
        // state, immediately revoke every unrevoked Telegram session
        // assertion (design §5 threat table). Marking, never deleting.
        const isNowActive = updatedUser.status === 'Active' && updatedUser.isActive !== false;
        if (wasActive && !isNowActive) {
            await revokeSessions({ userId: user._id, reason: 'user_deactivated' });
        }

        // Return user without password
        res.json({
            _id: updatedUser._id,
            name: updatedUser.name,
            email: updatedUser.email,
            role: updatedUser.role,
            department: updatedUser.department,
            departmentId: updatedUser.departmentId,
            designation: updatedUser.designation,
            status: updatedUser.status,
            branchId: updatedUser.branchId,
            avatarUrl: updatedUser.avatarUrl,
            isActive: (updatedUser as any).isActive,
            lastLogin: (updatedUser as any).lastLogin,
            managedDepartments: updatedUser.managedDepartments
        });
    } catch (error) {
        next(error);
    }
};

export const deleteUser = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const user = await User.findById(req.params.id);

        if (!user) {
            res.status(404);
            throw new Error('User not found');
        }

        // Protect Superuser from being deleted
        if (user.role === 'superuser') {
            res.status(403);
            throw new Error('Superuser cannot be deleted');
        }

        // RBAC: Non-superuser users can only delete users from their branch
        if (req.user && req.user.role !== 'superuser') {
            const userBranchId = (req.user as any).branchId?.toString() || (req.user as any).branchId;
            const targetUserBranchId = user.branchId?._id?.toString() || user.branchId?.toString();

            if (userBranchId !== targetUserBranchId) {
                res.status(403);
                throw new Error('Access denied: You can only delete users from your branch');
            }

            // Managers/Dept Admins can only delete users from their department (inc. managed)
            if (req.user.role === 'manager' || req.user.role === 'dept_admin') {
                const deptIds: string[] = [];
                if (req.user.departmentId) deptIds.push(req.user.departmentId.toString());
                if ((req.user as any).managedDepartments && (req.user as any).managedDepartments.length > 0) {
                    deptIds.push(...(req.user as any).managedDepartments.map((id: any) => id.toString()));
                }

                const isDeptMatch =
                    (user.departmentId && deptIds.includes(user.departmentId.toString())) ||
                    (user.department && req.user.department && user.department === req.user.department);

                if (!isDeptMatch) {
                    res.status(403);
                    throw new Error('You can only delete users from your department');
                }
            }
        }

        // Hard delete: first revoke every unrevoked Telegram session
        // assertion for the user (audit records retained; the user doc is
        // gone, so any presented assertion would fail the live lookup
        // regardless — this closes the window deterministically).
        await revokeSessions({ userId: user._id, reason: 'user_deleted' });

        await user.deleteOne();

        res.json({ message: 'User removed' });
    } catch (error) {
        next(error);
    }
};

// @desc    Update user custom permissions
// @route   PUT /api/users/:id/permissions
// @access  Private (Admin/Superuser)
export const updateUserPermissions = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const user = await User.findById(req.params.id);

        if (!user) {
            res.status(404);
            throw new Error('User not found');
        }

        const { useCustomPermissions, customPermissions } = req.body;

        (user as any).useCustomPermissions = useCustomPermissions ?? false;
        (user as any).customPermissions = customPermissions ?? [];

        await user.save();

        res.json({
            _id: user._id,
            useCustomPermissions: (user as any).useCustomPermissions,
            customPermissions: (user as any).customPermissions
        });
    } catch (error) {
        next(error);
    }
};
