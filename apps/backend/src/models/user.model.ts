import mongoose from 'mongoose';

const userSchema = new mongoose.Schema({
    username: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        lowercase: true
    },
    email: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        lowercase: true
    },
    name: {
        type: String,
        required: true,
        trim: true
    },
    avatarUrl: String,
    department: String,
    departmentId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Department'
    },
    // Additional departments managed by this user (for multi-dept managers)
    managedDepartments: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Department'
    }],
    branchId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Branch'
    },
    password: {
        type: String,
        required: true
    },
    designation: String,
    status: {
        type: String,
        enum: ['Active', 'Inactive', 'Offline', 'Away'],
        default: 'Active'
    },
    role: {
        type: String,
        enum: ['superuser', 'system_admin', 'admin', 'master_admin', 'manager', 'dept_admin', 'supervisor', 'technician', 'user', 'auditor'],
        default: 'user'
    },
    // Custom permissions that override default role permissions
    useCustomPermissions: {
        type: Boolean,
        default: false
    },
    customPermissions: [{
        resource: {
            type: String,
            required: true
        },
        actions: {
            view: { type: Boolean, default: false },
            create: { type: Boolean, default: false },
            edit: { type: Boolean, default: false },
            delete: { type: Boolean, default: false }
        }
    }],
    isActive: {
        type: Boolean,
        default: true
    },
    lastLogin: Date,
    telegramId: {
        type: String,
        unique: true,
        sparse: true,
        trim: true
    },
    telegramPairingTokenHash: String,
    telegramPairingExpiresAt: Date
}, {
    timestamps: true
});

import bcrypt from 'bcryptjs';

// ... schema definition ...

userSchema.pre('save', async function (next) {
    if (!this.isModified('password')) {
        next();
    }
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
});

userSchema.methods.matchPassword = async function (enteredPassword: string) {
    return await bcrypt.compare(enteredPassword, this.password);
};

export const User = mongoose.model('User', userSchema);
